// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package forge

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/brychanrobot/jj-view/internal/protocol"
)

const (
	defaultIdleTimeout = 15 * time.Minute
	maxStdoutLineBytes = 50 * 1024 * 1024 // 50 MB
	maxStderrTailBytes = 4 * 1024
)

var allowedMethods = map[string]bool{
	"detect":         true,
	"statuses":       true,
	"upload":         true,
	"prepareStack":   true,
	"syncStack":      true,
	"listComments":   true,
	"replyComment":   true,
	"resolveComment": true,
	"getFileContent": true,
}

// IsAllowedMethod reports whether method is permitted against a forge adapter daemon.
func IsAllowedMethod(method string) bool {
	return allowedMethods[method]
}

// SecurityError indicates that a forge request violated executable or method allowlists.
type SecurityError struct {
	Message string
}

func (e *SecurityError) Error() string {
	return e.Message
}

// AdapterError wraps a JSON-RPC error returned by the forge adapter daemon.
type AdapterError struct {
	Code    int
	Message string
	Data    any
}

func (e *AdapterError) Error() string {
	return e.Message
}

// Options configures a forge daemon Manager.
type Options struct {
	AllowedCommandFn func() string
	IdleTimeout      time.Duration
}

// Manager owns the lifecycle of a stdio JSON-RPC 2.0 forge adapter daemon.
type Manager struct {
	allowedCmdFn func() string
	idleTimeout  time.Duration

	mu     sync.Mutex
	active *daemonSession
	closed bool
}

// NewManager creates a new forge daemon Manager.
func NewManager(opts Options) *Manager {
	idle := opts.IdleTimeout
	if idle <= 0 {
		idle = defaultIdleTimeout
	}
	return &Manager{
		allowedCmdFn: opts.AllowedCommandFn,
		idleTimeout:  idle,
	}
}

// Request sends a single JSON-RPC 2.0 request to the forge adapter daemon,
// lazily starting or restarting `<command> serve` as needed.
func (m *Manager) Request(
	ctx context.Context,
	command string,
	method string,
	params json.RawMessage,
	timeout time.Duration,
) (json.RawMessage, error) {
	if !allowedMethods[method] {
		return nil, &SecurityError{Message: fmt.Sprintf("forge method %q is not permitted", method)}
	}

	binPath, err := m.resolveAllowedBinary(command)
	if err != nil {
		return nil, err
	}

	reqCtx := ctx
	var cancel context.CancelFunc
	if timeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	// Retry once if we caught a daemon that had just exited between calls.
	for attempt := 0; attempt < 2; attempt++ {
		sess, err := m.getOrStartSession(binPath)
		if err != nil {
			return nil, err
		}

		res, retryable, err := sess.call(reqCtx, method, params)
		if err == nil {
			return res, nil
		}
		if retryable && attempt == 0 && reqCtx.Err() == nil {
			m.dropSession(sess)
			continue
		}
		return nil, err
	}

	return nil, errors.New("forge daemon request failed after retry")
}

// Close shuts down any running forge adapter daemon cleanly using a 2-second grace period.
func (m *Manager) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return m.CloseContext(ctx)
}

// CloseContext shuts down any running forge adapter daemon, respecting ctx's deadline.
func (m *Manager) CloseContext(ctx context.Context) error {
	m.mu.Lock()
	m.closed = true
	sess := m.active
	m.active = nil
	m.mu.Unlock()

	if sess != nil {
		sess.shutdownContext(ctx)
	}
	return nil
}

func (m *Manager) resolveAllowedBinary(command string) (string, error) {
	if m.allowedCmdFn == nil {
		return "", &SecurityError{Message: "no code forge adapter command is configured"}
	}
	allowed := strings.TrimSpace(m.allowedCmdFn())
	if allowed == "" {
		return "", &SecurityError{Message: "no code forge adapter command is configured"}
	}

	requested := strings.TrimSpace(command)
	if requested == "" {
		requested = allowed
	}

	if !commandsMatch(requested, allowed) {
		return "", &SecurityError{Message: fmt.Sprintf("execution forbidden: %q does not match configured forge adapter", requested)}
	}

	clean := filepath.Clean(allowed)
	if !strings.ContainsAny(clean, `/\`) && filepath.Base(clean) == clean {
		p, err := exec.LookPath(clean)
		if err != nil {
			return "", fmt.Errorf("forge adapter not found on PATH: %s", clean)
		}
		return p, nil
	}

	absPath, err := filepath.Abs(clean)
	if err != nil {
		return "", fmt.Errorf("invalid forge adapter path: %w", err)
	}
	return absPath, nil
}

func commandsMatch(a, b string) bool {
	cleanA := filepath.Clean(a)
	cleanB := filepath.Clean(b)
	if runtime.GOOS == "windows" {
		if strings.EqualFold(cleanA, cleanB) {
			return true
		}
		absA, errA := filepath.Abs(cleanA)
		absB, errB := filepath.Abs(cleanB)
		return errA == nil && errB == nil && strings.EqualFold(absA, absB)
	}
	if cleanA == cleanB {
		return true
	}
	absA, errA := filepath.Abs(cleanA)
	absB, errB := filepath.Abs(cleanB)
	return errA == nil && errB == nil && absA == absB
}

func (m *Manager) getOrStartSession(binPath string) (*daemonSession, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.closed {
		return nil, errors.New("forge daemon manager is closed")
	}

	var modTime time.Time
	if fi, err := os.Stat(binPath); err == nil {
		modTime = fi.ModTime()
	}

	if m.active != nil {
		sameBinary := m.active.binPath == binPath
		if runtime.GOOS == "windows" {
			sameBinary = strings.EqualFold(m.active.binPath, binPath)
		}
		binaryUpgraded := !modTime.IsZero() && !m.active.modTime.IsZero() && !modTime.Equal(m.active.modTime)
		if !m.active.isDead() && sameBinary && (!binaryUpgraded || m.active.inFlight() > 0) {
			return m.active, nil
		}
		old := m.active
		m.active = nil
		go old.shutdown()
	}

	sess, err := startSession(binPath, modTime, m.idleTimeout, m.dropIdleSession)
	if err != nil {
		return nil, err
	}
	m.active = sess
	return sess, nil
}

func (m *Manager) dropSession(sess *daemonSession) {
	m.mu.Lock()
	if m.active == sess {
		m.active = nil
	}
	m.mu.Unlock()
	go sess.shutdown()
}

// dropIdleSession atomically verifies idle conditions under m.mu and sess.pendingMu
// before marking the session dead and clearing m.active, preventing a TOCTOU race
// where a concurrent Request() grabs an about-to-be-shut-down session.
func (m *Manager) dropIdleSession(sess *daemonSession) bool {
	m.mu.Lock()
	if m.active != sess {
		m.mu.Unlock()
		return false
	}
	sess.pendingMu.Lock()
	last := time.Unix(0, sess.lastActivity.Load())
	if len(sess.pending) > 0 || time.Since(last) < sess.idleTimeout {
		sess.pendingMu.Unlock()
		m.mu.Unlock()
		return false
	}
	sess.dead.Store(true)
	m.active = nil
	sess.pendingMu.Unlock()
	m.mu.Unlock()

	go sess.shutdown()
	return true
}

type rpcResult struct {
	result json.RawMessage
	err    error
}

type daemonSession struct {
	binPath     string
	modTime     time.Time
	idleTimeout time.Duration
	onIdle      func(*daemonSession) bool

	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr io.ReadCloser

	writeMu sync.Mutex

	pendingMu sync.Mutex
	pending   map[int64]chan rpcResult
	nextID    atomic.Int64

	stderrMu   sync.Mutex
	stderrBuf  bytes.Buffer
	stderrDone chan struct{}

	lastActivity atomic.Int64
	dead         atomic.Bool
	done         chan struct{}
	exitErr      error
	shutdownOnce sync.Once
	idleStop     chan struct{}
}

func startSession(
	binPath string,
	modTime time.Time,
	idleTimeout time.Duration,
	onIdle func(*daemonSession) bool,
) (*daemonSession, error) {
	target := binPath
	args := []string{"serve"}
	if runtime.GOOS == "windows" && (strings.HasSuffix(strings.ToLower(binPath), ".js") ||
		strings.HasSuffix(strings.ToLower(binPath), ".mjs") ||
		strings.HasSuffix(strings.ToLower(binPath), ".cjs")) {
		target = "node"
		args = []string{binPath, "serve"}
	}

	cmd := exec.Command(target, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("creating forge daemon stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("creating forge daemon stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("creating forge daemon stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
		return nil, fmt.Errorf("starting forge daemon %q: %w", binPath, err)
	}

	s := &daemonSession{
		binPath:     binPath,
		modTime:     modTime,
		idleTimeout: idleTimeout,
		onIdle:      onIdle,
		cmd:         cmd,
		stdin:       stdin,
		stdout:      stdout,
		stderr:      stderr,
		pending:     make(map[int64]chan rpcResult),
		stderrDone:  make(chan struct{}),
		done:        make(chan struct{}),
		idleStop:    make(chan struct{}),
	}
	s.lastActivity.Store(time.Now().UnixNano())

	go s.readStderr()
	go s.readLoop()
	go s.idleWatchdog()

	return s, nil
}

func (s *daemonSession) isDead() bool {
	return s.dead.Load()
}

func (s *daemonSession) inFlight() int {
	s.pendingMu.Lock()
	defer s.pendingMu.Unlock()
	return len(s.pending)
}

func (s *daemonSession) readStderr() {
	defer close(s.stderrDone)
	buf := make([]byte, 1024)
	for {
		n, err := s.stderr.Read(buf)
		if n > 0 {
			s.stderrMu.Lock()
			s.stderrBuf.Write(buf[:n])
			if s.stderrBuf.Len() > maxStderrTailBytes {
				overflow := s.stderrBuf.Len() - maxStderrTailBytes
				s.stderrBuf.Next(overflow)
			}
			s.stderrMu.Unlock()
		}
		if err != nil {
			return
		}
	}
}

func (s *daemonSession) stderrTail() string {
	s.stderrMu.Lock()
	defer s.stderrMu.Unlock()
	return strings.TrimSpace(s.stderrBuf.String())
}

func (s *daemonSession) readLoop() {
	var readErr error
	defer func() {
		s.dead.Store(true)
		close(s.idleStop)

		// If stdout read failed for a reason other than clean EOF (e.g., line
		// exceeded maxStdoutLineBytes), terminate the child so cmd.Wait cannot hang.
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			s.writeMu.Lock()
			_ = s.stdin.Close()
			s.writeMu.Unlock()
			if s.cmd.Process != nil {
				_ = s.cmd.Process.Kill()
			}
		}

		// Per os/exec.Cmd.StderrPipe contract, finish draining stderr before Wait().
		<-s.stderrDone
		s.exitErr = s.cmd.Wait()

		errMsg := "forge daemon exited unexpectedly"
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			errMsg = readErr.Error()
		} else if tail := s.stderrTail(); tail != "" {
			errMsg = fmt.Sprintf("%s: %s", errMsg, tail)
		} else if s.exitErr != nil {
			errMsg = fmt.Sprintf("%s: %v", errMsg, s.exitErr)
		}
		failErr := errors.New(errMsg)

		// Deliver failErr to all pending waiters BEFORE closing s.done so
		// callers never race into s.done and lose crash diagnostics.
		s.pendingMu.Lock()
		for id, ch := range s.pending {
			ch <- rpcResult{err: failErr}
			delete(s.pending, id)
		}
		s.pendingMu.Unlock()

		close(s.done)
	}()

	reader := bufio.NewReaderSize(s.stdout, 64*1024)
	for {
		line, err := readBoundedLine(reader, maxStdoutLineBytes)
		if err != nil {
			readErr = err
			return
		}
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}

		var env struct {
			JSONRPC string             `json:"jsonrpc"`
			ID      *json.RawMessage   `json:"id"`
			Result  json.RawMessage    `json:"result"`
			Error   *protocol.RPCError `json:"error"`
		}
		if err := json.Unmarshal(line, &env); err != nil {
			continue
		}
		if env.ID == nil {
			continue
		}
		var id int64
		if err := json.Unmarshal(*env.ID, &id); err != nil {
			continue
		}

		s.pendingMu.Lock()
		ch, ok := s.pending[id]
		if ok {
			delete(s.pending, id)
		}
		s.pendingMu.Unlock()
		if !ok {
			continue
		}

		s.lastActivity.Store(time.Now().UnixNano())
		if env.Error != nil {
			ch <- rpcResult{
				err: &AdapterError{
					Code:    env.Error.Code,
					Message: env.Error.Message,
					Data:    env.Error.Data,
				},
			}
			continue
		}
		ch <- rpcResult{result: env.Result}
	}
}

func readBoundedLine(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf []byte
	for {
		chunk, isPrefix, err := r.ReadLine()
		if err != nil {
			return nil, err
		}
		if len(buf)+len(chunk) > maxBytes {
			return nil, fmt.Errorf("forge daemon response exceeded %d bytes", maxBytes)
		}
		buf = append(buf, chunk...)
		if !isPrefix {
			return buf, nil
		}
	}
}

func (s *daemonSession) idleWatchdog() {
	checkInterval := s.idleTimeout / 2
	if checkInterval < 50*time.Millisecond {
		checkInterval = 50 * time.Millisecond
	}
	if checkInterval > time.Minute {
		checkInterval = time.Minute
	}
	ticker := time.NewTicker(checkInterval)
	defer ticker.Stop()

	for {
		select {
		case <-s.idleStop:
			return
		case <-ticker.C:
			if s.inFlight() > 0 {
				continue
			}
			last := time.Unix(0, s.lastActivity.Load())
			if time.Since(last) >= s.idleTimeout {
				if s.onIdle != nil {
					if s.onIdle(s) {
						return
					}
					continue
				}
				s.shutdown()
				return
			}
		}
	}
}

func (s *daemonSession) writePayload(payload []byte) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if s.dead.Load() {
		return errors.New("forge daemon is no longer running")
	}
	_, err := s.stdin.Write(payload)
	return err
}

func (s *daemonSession) writeJSONLine(v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	return s.writePayload(payload)
}

func (s *daemonSession) call(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, bool, error) {
	if s.dead.Load() {
		return nil, true, errors.New("forge daemon is not running")
	}

	if len(params) == 0 {
		params = json.RawMessage("{}")
	}
	id := s.nextID.Add(1)
	wireReq := struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      int64           `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}{
		JSONRPC: "2.0",
		ID:      id,
		Method:  method,
		Params:  params,
	}
	// Marshal before registering in pending or writing so serialization errors
	// fail fast without tearing down a healthy daemon.
	payload, err := json.Marshal(wireReq)
	if err != nil {
		return nil, false, fmt.Errorf("encoding forge request: %w", err)
	}
	payload = append(payload, '\n')

	ch := make(chan rpcResult, 1)
	s.pendingMu.Lock()
	if s.dead.Load() {
		s.pendingMu.Unlock()
		return nil, true, errors.New("forge daemon is not running")
	}
	s.pending[id] = ch
	s.pendingMu.Unlock()

	s.lastActivity.Store(time.Now().UnixNano())
	if err := s.writePayload(payload); err != nil {
		s.pendingMu.Lock()
		delete(s.pending, id)
		s.pendingMu.Unlock()
		return nil, true, fmt.Errorf("writing request to forge daemon: %w", err)
	}

	select {
	case res := <-ch:
		return res.result, false, res.err
	case <-ctx.Done():
		s.lastActivity.Store(time.Now().UnixNano())
		s.pendingMu.Lock()
		delete(s.pending, id)
		s.pendingMu.Unlock()

		// Best-effort cancel notification so the adapter aborts in-flight RPCs.
		_ = s.writeJSONLine(struct {
			JSONRPC string `json:"jsonrpc"`
			Method  string `json:"method"`
			Params  any    `json:"params"`
		}{
			JSONRPC: "2.0",
			Method:  "$/cancelRequest",
			Params:  map[string]int64{"id": id},
		})
		return nil, false, ctx.Err()
	case <-s.done:
		select {
		case res := <-ch:
			return res.result, false, res.err
		default:
			return nil, false, errors.New("forge daemon exited while handling request")
		}
	}
}

func (s *daemonSession) shutdown() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	s.shutdownContext(ctx)
}

func (s *daemonSession) shutdownContext(ctx context.Context) {
	s.shutdownOnce.Do(func() {
		s.dead.Store(true)
		s.writeMu.Lock()
		_ = s.stdin.Close()
		s.writeMu.Unlock()

		select {
		case <-s.done:
		case <-ctx.Done():
			if s.cmd.Process != nil {
				_ = s.cmd.Process.Kill()
			}
			<-s.done
		}
	})
}
