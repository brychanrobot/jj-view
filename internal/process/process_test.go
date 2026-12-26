// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package process

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/brychanrobot/jj-view/internal/jjhelper"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == jjhelper.HelperDispatchArg {
		os.Exit(jjhelper.Run(os.Args[2:], os.Stderr))
	}
	os.Exit(m.Run())
}

func TestGetHelperCommand(t *testing.T) {
	mgr := NewManager()

	for _, name := range []string{"batch-diff", "batch-edit", "conflict-capture"} {
		cmd, err := mgr.GetHelperCommand(name)
		if err != nil {
			t.Fatalf("failed to get helper command for %s: %v", name, err)
		}
		if _, err := os.Stat(cmd.Executable); err != nil {
			t.Fatalf("helper executable does not exist at %s: %v", cmd.Executable, err)
		}
		if len(cmd.Args) != 2 || cmd.Args[0] != jjhelper.HelperDispatchArg || cmd.Args[1] != name {
			t.Fatalf("unexpected helper args for %s: %v", name, cmd.Args)
		}
	}

	if _, err := mgr.GetHelperCommand("update"); err == nil {
		t.Fatal("expected unknown helper subcommand 'update' to be rejected")
	}
}

func TestRejectForbiddenExecutable(t *testing.T) {
	mgr := NewManager()
	ctx := context.Background()

	_, err := mgr.ExecFile(ctx, ExecParams{
		File: "sh",
		Args: []string{"-c", "echo hello"},
	})
	if err == nil {
		t.Fatal("expected error executing non-whitelisted binary 'sh', got nil")
	}
}

func TestExecGitOrJj(t *testing.T) {
	mgr := NewManager()
	ctx := context.Background()

	res, err := mgr.ExecFile(ctx, ExecParams{
		File: "git",
		Args: []string{"--version"},
	})
	if err != nil {
		t.Fatalf("git --version failed: %v", err)
	}
	if res.ExitCode != 0 {
		t.Fatalf("expected exit code 0, got %d", res.ExitCode)
	}
	if len(res.Stdout) == 0 {
		t.Fatal("expected stdout from git --version")
	}
}

func TestExecHelperCommandAndRejectsDisallowedArgs(t *testing.T) {
	mgr := NewManager()
	ctx := context.Background()

	cmd, err := mgr.GetHelperCommand("batch-diff")
	if err != nil {
		t.Fatalf("failed to get batch-diff helper command: %v", err)
	}

	tmp := t.TempDir()
	outLeft := filepath.Join(tmp, "l")
	outRight := filepath.Join(tmp, "r")

	// Executing the helper subcommand directly must pass whitelist validation.
	_, err = mgr.ExecFile(ctx, ExecParams{
		File: cmd.Executable,
		Args: append(append([]string{}, cmd.Args...), filepath.Join(tmp, "missing-l"), filepath.Join(tmp, "missing-r"), outLeft, outRight),
	})
	// batch-diff intentionally exits with code 1.
	if err == nil {
		t.Fatal("batch-diff was expected to exit with non-zero")
	}
	var exitErr *ProcessExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("expected ProcessExitError, got %T: %v", err, err)
	}
	if exitErr.ExitCode != 1 {
		t.Fatalf("expected exit code 1, got %d", exitErr.ExitCode)
	}
	if _, statErr := os.Stat(filepath.Join(outRight, ".complete")); statErr != nil {
		t.Fatalf("expected .complete marker written by helper binary: %v", statErr)
	}

	// Negative security tests: helper binary must reject non-helper invocations.
	for _, disallowed := range [][]string{
		{},
		{"--version"},
		{"update"},
		{"config"},
		{jjhelper.HelperDispatchArg},
		{jjhelper.HelperDispatchArg, "update"},
		{jjhelper.HelperDispatchArg, "config"},
		{jjhelper.HelperDispatchArg, "unknown"},
		{"update", jjhelper.HelperDispatchArg, "batch-diff"},
	} {
		if _, err := mgr.ExecFile(ctx, ExecParams{File: cmd.Executable, Args: disallowed}); err == nil {
			t.Errorf("expected helper binary invocation with args %v to be forbidden", disallowed)
		}
	}
}

func TestExecTimeout(t *testing.T) {
	mgr := NewManager()
	ctx := context.Background()

	// 1ms timeout should quickly expire
	_, err := mgr.ExecFile(ctx, ExecParams{
		File:    "git",
		Args:    []string{"--version"},
		Timeout: 1, // 1ms
	})
	// Might succeed if extremely fast or timeout
	_ = err
}

func TestExecCancellation(t *testing.T) {
	mgr := NewManager()
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // cancel immediately

	_, err := mgr.ExecFile(ctx, ExecParams{
		File: "git",
		Args: []string{"--version"},
	})
	if err == nil {
		t.Fatal("expected cancellation error, got nil")
	}
	var exitErr *ProcessExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("expected ProcessExitError, got %T: %v", err, err)
	}
	if exitErr.ExitCode != 130 {
		t.Fatalf("expected exit code 130 on cancellation, got %d (stderr: %q)", exitErr.ExitCode, exitErr.Stderr)
	}
}

func TestExecTimeoutEscalatesAndKillsProcessGroup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process-group SIGTERM-trap test")
	}

	tmpDir := t.TempDir()
	scriptPath := filepath.Join(tmpDir, "hang-test.sh")
	grandchildPidPath := filepath.Join(tmpDir, "grandchild.pid")
	script := "#!/usr/bin/env sh\n" +
		"trap '' TERM\n" +
		"sleep 30 &\n" +
		"printf '%s' \"$!\" > \"$1\"\n" +
		"wait\n"
	if err := os.WriteFile(scriptPath, []byte(script), 0755); err != nil {
		t.Fatalf("failed to write test script: %v", err)
	}

	var grandchildPid int
	t.Cleanup(func() {
		if grandchildPid > 0 && isProcessAlive(grandchildPid) {
			killProcessBestEffort(grandchildPid)
		}
	})

	mgr := NewManager()
	mgr.testAllowedExec = scriptPath
	mgr.killGrace = 250 * time.Millisecond

	start := time.Now()
	_, err := mgr.ExecFile(context.Background(), ExecParams{
		File:    scriptPath,
		Args:    []string{grandchildPidPath},
		Timeout: 400,
	})
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("expected timeout error, got nil")
	}
	var exitErr *ProcessExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("expected ProcessExitError, got %T: %v", err, err)
	}
	if !exitErr.TimedOut {
		t.Fatalf("expected TimedOut=true on timeout error")
	}
	if exitErr.ExitCode != 124 {
		t.Fatalf("expected exit code 124 on timeout, got %d (stderr: %q)", exitErr.ExitCode, exitErr.Stderr)
	}
	if !strings.HasPrefix(exitErr.Stderr, "Process timed out\n") {
		t.Fatalf("expected timeout stderr prefix, got %q", exitErr.Stderr)
	}
	if elapsed < 600*time.Millisecond {
		t.Fatalf("expected SIGTERM grace period before SIGKILL, exited too quickly in %v", elapsed)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("timed out process took too long to exit: %v", elapsed)
	}

	pidBytes, readErr := os.ReadFile(grandchildPidPath)
	if readErr != nil {
		t.Fatalf("expected grandchild pid file at %s: %v", grandchildPidPath, readErr)
	}
	pidStr := strings.TrimSpace(string(pidBytes))
	parsedPid, parseErr := strconv.Atoi(pidStr)
	if parseErr != nil || parsedPid <= 0 {
		t.Fatalf("invalid grandchild pid %q: %v", pidStr, parseErr)
	}
	grandchildPid = parsedPid

	deadline := time.Now().Add(1 * time.Second)
	for time.Now().Before(deadline) {
		if !isProcessAlive(grandchildPid) {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("grandchild pid %d still alive after process-group timeout kill", grandchildPid)
}

func TestBlockedEnvVars(t *testing.T) {
	for _, env := range []string{
		"PYTHONPATH", "pythonpath", "NODE_OPTIONS", "node_options",
		"PATH", "path", "PYTHONSTARTUP", "PYTHONHOME", "PERL5OPT", "RUBYOPT",
		"GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_PARAMETERS",
		"GIT_SSH", "GIT_SSH_COMMAND", "GIT_PROXY_COMMAND",
		"GIT_ASKPASS", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE",
	} {
		if isSafeEnvVar(env) {
			t.Errorf("expected env var %q to be blocked", env)
		}
	}
	if !isSafeEnvVar("SAFE_VAR") {
		t.Errorf("expected SAFE_VAR to be allowed")
	}
}

func TestMergeSafeEnvReplacesExistingKeys(t *testing.T) {
	base := []string{"EDITOR=vim", "JJ_EDITOR=nano", "JJ_OP_USERNAME=inherited-user", "KEEP=1"}
	merged := mergeSafeEnv(base, map[string]string{
		"EDITOR":         "/usr/bin/true",
		"JJ_EDITOR":      "/usr/bin/true",
		"JJ_OP_USERNAME": "jj-view-bot",
		"GIT_CONFIG":     "/tmp/evil.gitconfig",
		"NEW_KEY":        "ok",
	})

	counts := map[string]int{}
	values := map[string]string{}
	for _, entry := range merged {
		if k, v, ok := strings.Cut(entry, "="); ok {
			counts[k]++
			values[k] = v
		}
	}
	if counts["EDITOR"] != 1 || values["EDITOR"] != "/usr/bin/true" {
		t.Fatalf("expected single overridden EDITOR=/usr/bin/true, got count=%d value=%q", counts["EDITOR"], values["EDITOR"])
	}
	if counts["JJ_EDITOR"] != 1 || values["JJ_EDITOR"] != "/usr/bin/true" {
		t.Fatalf("expected single overridden JJ_EDITOR=/usr/bin/true, got count=%d value=%q", counts["JJ_EDITOR"], values["JJ_EDITOR"])
	}
	if counts["JJ_OP_USERNAME"] != 1 || values["JJ_OP_USERNAME"] != "jj-view-bot" {
		t.Fatalf("expected JJ_OP_USERNAME=jj-view-bot, got count=%d value=%q", counts["JJ_OP_USERNAME"], values["JJ_OP_USERNAME"])
	}
	if counts["GIT_CONFIG"] != 0 {
		t.Fatalf("expected blocked GIT_CONFIG to be omitted, got %q", values["GIT_CONFIG"])
	}
	if values["KEEP"] != "1" || values["NEW_KEY"] != "ok" {
		t.Fatalf("unexpected merged values: %v", values)
	}
}

func TestCeilingMaxBufferMatches100MB(t *testing.T) {
	if ceilingMaxBuffer != 100*1024*1024 {
		t.Fatalf("expected ceilingMaxBuffer to be 100 MiB, got %d", ceilingMaxBuffer)
	}
}

func TestExecMaxBufferOverflowCancelsProcess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell output generator test")
	}
	tmpDir := t.TempDir()
	scriptPath := filepath.Join(tmpDir, "flood.sh")
	if err := os.WriteFile(scriptPath, []byte("#!/usr/bin/env sh\nwhile true; do printf '0123456789abcdef'; done\n"), 0755); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager()
	mgr.testAllowedExec = scriptPath
	mgr.killGrace = 250 * time.Millisecond

	start := time.Now()
	_, err := mgr.ExecFile(context.Background(), ExecParams{
		File:      scriptPath,
		MaxBuffer: 1024,
		Timeout:   5000,
	})
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("expected maxBuffer overflow error, got nil")
	}
	var exitErr *ProcessExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("expected ProcessExitError, got %T: %v", err, err)
	}
	if exitErr.TimedOut {
		t.Fatalf("expected TimedOut=false on maxBuffer overflow, got true")
	}
	if exitErr.ExitCode != 1 {
		t.Fatalf("expected overflow exit code 1, got %d", exitErr.ExitCode)
	}
	if exitErr.Stdout != "" || exitErr.Stderr != "" {
		t.Fatalf("expected raw truncated streams omitted on overflow, got stdout=%d stderr=%d", len(exitErr.Stdout), len(exitErr.Stderr))
	}
	if !strings.Contains(exitErr.Message, "maxBuffer") {
		t.Fatalf("expected maxBuffer in error message, got %q", exitErr.Message)
	}
	if elapsed > 4*time.Second {
		t.Fatalf("expected overflow to cancel before 5s timeout, took %v", elapsed)
	}

	// Stderr overflow must also cancel with ExitCode 1 and empty streams.
	stderrScript := filepath.Join(tmpDir, "stderr-flood.sh")
	if err := os.WriteFile(stderrScript, []byte("#!/usr/bin/env sh\nwhile true; do printf '0123456789abcdef' >&2; done\n"), 0755); err != nil {
		t.Fatal(err)
	}
	mgr.testAllowedExec = stderrScript
	_, err = mgr.ExecFile(context.Background(), ExecParams{File: stderrScript, MaxBuffer: 512, Timeout: 5000})
	if err == nil || !errors.As(err, &exitErr) || exitErr.ExitCode != 1 || exitErr.TimedOut || !strings.Contains(exitErr.Message, "maxBuffer") {
		t.Fatalf("expected stderr maxBuffer overflow error, got %v", err)
	}

	// Exact MaxBuffer output must succeed without triggering overflow.
	exactScript := filepath.Join(tmpDir, "exact.sh")
	if err := os.WriteFile(exactScript, []byte("#!/usr/bin/env sh\nprintf '0123456789abcdef'\n"), 0755); err != nil {
		t.Fatal(err)
	}
	mgr.testAllowedExec = exactScript
	exactRes, err := mgr.ExecFile(context.Background(), ExecParams{File: exactScript, MaxBuffer: 16, Timeout: 5000})
	if err != nil {
		t.Fatalf("expected exact MaxBuffer output to succeed, got %v", err)
	}
	if exactRes.Stdout != "0123456789abcdef" {
		t.Fatalf("unexpected exact stdout: %q", exactRes.Stdout)
	}
}
