// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package forge

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func writeFakeDaemonScript(t *testing.T, scriptBody string) string {
	t.Helper()
	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "fake-forge-adapter.js")
	content := "#!/usr/bin/env node\n" + scriptBody
	if err := os.WriteFile(scriptPath, []byte(content), 0755); err != nil {
		t.Fatalf("failed to write fake daemon script: %v", err)
	}
	return scriptPath
}

const standardFakeDaemonJS = `
const readline = require('node:readline');
if (process.argv[2] !== 'serve') {
  console.error('expected serve subcommand, got:', process.argv[2]);
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const timers = new Map();
const pid = process.pid;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === '$/cancelRequest') {
    const id = msg.params && msg.params.id;
    const t = timers.get(id);
    if (t) {
      clearTimeout(t);
      timers.delete(id);
    }
    return;
  }
  if (msg.method === 'detect') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { detected: true, id: 'fake', displayName: 'Fake', changeTerm: 'PR', uploadModel: 'branch-stack', supportsStackSync: true, pid }
    }) + '\n');
    return;
  }
  if (msg.method === 'statuses') {
    if (msg.params && msg.params.delayMs) {
      const t = setTimeout(() => {
        timers.delete(msg.id);
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: [{ commitId: msg.params.revisions[0], changeId: 'chg1', info: null, pid }]
        }) + '\n');
      }, msg.params.delayMs);
      timers.set(msg.id, t);
      return;
    }
    if (msg.params && msg.params.fail) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'adapter boom' }
      }) + '\n');
      return;
    }
    if (msg.params && msg.params.crash) {
      console.error('fatal simulated crash');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: [{ commitId: (msg.params.revisions || [])[0] || '', changeId: 'chg1', info: null, pid }]
    }) + '\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'unknown method: ' + msg.method }
  }) + '\n');
});
`

func TestManager_ReusesDaemonAcrossRequests(t *testing.T) {
	script := writeFakeDaemonScript(t, standardFakeDaemonJS)
	mgr := NewManager(Options{
		AllowedCommandFn: func() string { return script },
	})
	defer mgr.Close()

	res1, err := mgr.Request(context.Background(), script, "detect", json.RawMessage(`{"workspaceRoot":"/tmp"}`), 5*time.Second)
	if err != nil {
		t.Fatalf("first request failed: %v", err)
	}
	res2, err := mgr.Request(context.Background(), script, "detect", json.RawMessage(`{"workspaceRoot":"/tmp"}`), 5*time.Second)
	if err != nil {
		t.Fatalf("second request failed: %v", err)
	}

	var r1, r2 struct {
		Detected bool `json:"detected"`
		PID      int  `json:"pid"`
	}
	if err := json.Unmarshal(res1, &r1); err != nil {
		t.Fatalf("unmarshal r1: %v", err)
	}
	if err := json.Unmarshal(res2, &r2); err != nil {
		t.Fatalf("unmarshal r2: %v", err)
	}
	if !r1.Detected || r1.PID == 0 || r1.PID != r2.PID {
		t.Fatalf("expected same warm daemon PID, got r1=%+v r2=%+v", r1, r2)
	}
}

func TestManager_ConcurrentRequestsAndErrors(t *testing.T) {
	script := writeFakeDaemonScript(t, standardFakeDaemonJS)
	mgr := NewManager(Options{
		AllowedCommandFn: func() string { return script },
	})
	defer mgr.Close()

	var wg sync.WaitGroup
	errs := make(chan error, 3)

	wg.Add(1)
	go func() {
		defer wg.Done()
		raw, err := mgr.Request(context.Background(), script, "statuses", json.RawMessage(`{"revisions":["slow"],"delayMs":150}`), 5*time.Second)
		if err != nil {
			errs <- err
			return
		}
		if !strings.Contains(string(raw), `"slow"`) {
			errs <- errors.New("expected slow revision in response")
		}
	}()

	wg.Add(1)
	go func() {
		defer wg.Done()
		raw, err := mgr.Request(context.Background(), script, "statuses", json.RawMessage(`{"revisions":["fast"]}`), 5*time.Second)
		if err != nil {
			errs <- err
			return
		}
		if !strings.Contains(string(raw), `"fast"`) {
			errs <- errors.New("expected fast revision in response")
		}
	}()

	wg.Add(1)
	go func() {
		defer wg.Done()
		_, err := mgr.Request(context.Background(), script, "statuses", json.RawMessage(`{"fail":true}`), 5*time.Second)
		var adapterErr *AdapterError
		if !errors.As(err, &adapterErr) || adapterErr.Message != "adapter boom" {
			errs <- errors.New("expected AdapterError('adapter boom')")
		}
	}()

	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func TestManager_SecurityAllowlists(t *testing.T) {
	script := writeFakeDaemonScript(t, standardFakeDaemonJS)
	mgr := NewManager(Options{
		AllowedCommandFn: func() string { return script },
	})
	defer mgr.Close()

	_, err := mgr.Request(context.Background(), script, "evilMethod", json.RawMessage(`{}`), 5*time.Second)
	var secErr *SecurityError
	if !errors.As(err, &secErr) {
		t.Fatalf("expected SecurityError for disallowed method, got %v", err)
	}

	_, err = mgr.Request(context.Background(), "/bin/sh", "detect", json.RawMessage(`{}`), 5*time.Second)
	if !errors.As(err, &secErr) {
		t.Fatalf("expected SecurityError for mismatched command, got %v", err)
	}
}

func TestManager_RestartsAfterCrashAndIdleTimeout(t *testing.T) {
	script := writeFakeDaemonScript(t, standardFakeDaemonJS)
	mgr := NewManager(Options{
		AllowedCommandFn: func() string { return script },
		IdleTimeout:      250 * time.Millisecond,
	})
	defer mgr.Close()

	raw1, err := mgr.Request(context.Background(), script, "detect", json.RawMessage(`{}`), 5*time.Second)
	if err != nil {
		t.Fatalf("initial detect failed: %v", err)
	}
	var r1 struct{ PID int }
	_ = json.Unmarshal(raw1, &r1)

	// Trigger crash; verify stderr diagnostics are preserved and next request restarts with a new PID.
	_, crashErr := mgr.Request(context.Background(), script, "statuses", json.RawMessage(`{"crash":true}`), 5*time.Second)
	if crashErr == nil {
		t.Fatalf("expected error on simulated crash")
	}
	if !strings.Contains(crashErr.Error(), "fatal simulated crash") {
		t.Fatalf("expected crash stderr diagnostics in error, got %q", crashErr.Error())
	}

	raw2, err := mgr.Request(context.Background(), script, "detect", json.RawMessage(`{}`), 5*time.Second)
	if err != nil {
		t.Fatalf("detect after crash failed: %v", err)
	}
	var r2 struct{ PID int }
	_ = json.Unmarshal(raw2, &r2)
	if r2.PID == 0 || r2.PID == r1.PID {
		t.Fatalf("expected new PID after crash, got old=%d new=%d", r1.PID, r2.PID)
	}

	// Poll until idle watchdog drops the active session, then verify next call spawns a fresh PID.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		mgr.mu.Lock()
		active := mgr.active
		mgr.mu.Unlock()
		if active == nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	raw3, err := mgr.Request(context.Background(), script, "detect", json.RawMessage(`{}`), 5*time.Second)
	if err != nil {
		t.Fatalf("detect after idle failed: %v", err)
	}
	var r3 struct{ PID int }
	_ = json.Unmarshal(raw3, &r3)
	if r3.PID == 0 || r3.PID == r2.PID {
		t.Fatalf("expected new PID after idle timeout, got prev=%d new=%d", r2.PID, r3.PID)
	}
}

func TestManager_RecyclesDaemonOnBinaryModTimeChange(t *testing.T) {
	script := writeFakeDaemonScript(t, standardFakeDaemonJS)
	mgr := NewManager(Options{
		AllowedCommandFn: func() string { return script },
	})
	defer mgr.Close()

	raw1, err := mgr.Request(context.Background(), script, "detect", json.RawMessage(`{}`), 5*time.Second)
	if err != nil {
		t.Fatalf("initial detect failed: %v", err)
	}
	var r1 struct{ PID int }
	_ = json.Unmarshal(raw1, &r1)

	newTime := time.Now().Add(5 * time.Second)
	if err := os.Chtimes(script, newTime, newTime); err != nil {
		t.Fatalf("os.Chtimes failed: %v", err)
	}

	raw2, err := mgr.Request(context.Background(), script, "detect", json.RawMessage(`{}`), 5*time.Second)
	if err != nil {
		t.Fatalf("detect after mtime change failed: %v", err)
	}
	var r2 struct{ PID int }
	_ = json.Unmarshal(raw2, &r2)
	if r2.PID == 0 || r2.PID == r1.PID {
		t.Fatalf("expected new PID after binary mtime change, got old=%d new=%d", r1.PID, r2.PID)
	}
}

func TestManager_CancelsRequest(t *testing.T) {
	script := writeFakeDaemonScript(t, standardFakeDaemonJS)
	mgr := NewManager(Options{
		AllowedCommandFn: func() string { return script },
	})
	defer mgr.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()

	_, err := mgr.Request(ctx, script, "statuses", json.RawMessage(`{"revisions":["slow"],"delayMs":5000}`), 5*time.Second)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got %v", err)
	}

	// Daemon should remain healthy after cancellation.
	if _, err := mgr.Request(context.Background(), script, "detect", json.RawMessage(`{}`), 5*time.Second); err != nil {
		t.Fatalf("expected daemon to stay healthy after cancellation, got %v", err)
	}
}
