// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package process

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"

	"github.com/brychanrobot/jj-view/internal/jjhelper"
)

const (
	defaultMaxBuffer = 10 * 1024 * 1024  // 10 MB
	ceilingMaxBuffer = 100 * 1024 * 1024 // 100 MB ceiling
	defaultKillGrace = 2 * time.Second
)

// Dangerous environment variable prefixes that could hijack process execution.
var blockedEnvPrefixes = []string{
	"LD_",
	"DYLD_",
	"GIT_EXTERNAL_DIFF",
	"GIT_SSH",
	"GIT_PROXY_COMMAND",
	"GIT_EXEC_PATH",
	"GIT_CONFIG",
	"GIT_PAGER",
	"GIT_ASKPASS",
	"SSH_ASKPASS",
	"JJ_CONFIG",
	"JJ_PAGER",
	"BASH_ENV",
	"ENV",
	"PAGER",
	"SHELL",
	"IFS",
	"PYTHONPATH",
	"PYTHONSTARTUP",
	"PYTHONHOME",
	"NODE_OPTIONS",
	"PERL5OPT",
	"RUBYOPT",
	"PATH",
}

// ExecParams defines the parameters for process execution.
type ExecParams struct {
	File      string            `json:"file"`
	Args      []string          `json:"args"`
	Cwd       string            `json:"cwd,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	Timeout   int               `json:"timeout,omitempty"`   // in milliseconds
	MaxBuffer int               `json:"maxBuffer,omitempty"` // in bytes
}

// ExecResult represents the result of executing a process.
type ExecResult struct {
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	ExitCode int    `json:"exitCode"`
}

// ProcessExitError is returned when a process exits with a non-zero exit code.
type ProcessExitError struct {
	ExitCode int    `json:"exitCode"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	Message  string `json:"message"`
	TimedOut bool   `json:"timedOut,omitempty"`
}

func (e *ProcessExitError) Error() string {
	return e.Message
}

// HelperCommand describes the executable and leading arguments used to invoke
// a jj-view helper subcommand.
type HelperCommand struct {
	Executable string   `json:"executable"`
	Args       []string `json:"args"`
}

// ManagerOptions configures process execution and helper binary resolution.
type ManagerOptions struct {
	HelperBinary     string
	HelperPrefixArgs []string
}

// Manager handles process execution and helper subcommand invocation.
type Manager struct {
	helperBinary     string
	helperPrefixArgs []string
	killGrace        time.Duration
	// testAllowedExec is an unexported hook for package-internal process tests.
	testAllowedExec string
}

func canonicalPath(p string) string {
	cleaned := strings.TrimSuffix(p, " (deleted)")
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return resolved
	}
	if abs, err := filepath.Abs(cleaned); err == nil {
		return abs
	}
	return filepath.Clean(cleaned)
}

func pathsMatch(a, b string) bool {
	ca := canonicalPath(a)
	cb := canonicalPath(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

// NewManager creates a new process manager bound to the configured helper
// binary (defaulting to the current executable invoked with "__helper").
func NewManager(opts ...ManagerOptions) *Manager {
	var cfg ManagerOptions
	if len(opts) > 0 {
		cfg = opts[0]
	}

	helperBinary := cfg.HelperBinary
	if helperBinary == "" {
		if exe, err := os.Executable(); err == nil {
			helperBinary = exe
		}
	}
	if helperBinary != "" {
		helperBinary = canonicalPath(helperBinary)
	}

	var prefixArgs []string
	if cfg.HelperPrefixArgs != nil {
		prefixArgs = make([]string, len(cfg.HelperPrefixArgs))
		copy(prefixArgs, cfg.HelperPrefixArgs)
	} else if cfg.HelperBinary == "" {
		prefixArgs = []string{jjhelper.HelperDispatchArg}
	}

	return &Manager{
		helperBinary:     helperBinary,
		helperPrefixArgs: prefixArgs,
		killGrace:        defaultKillGrace,
	}
}

// GetHelperCommand returns the executable and leading arguments for invoking
// the requested helper subcommand.
func (m *Manager) GetHelperCommand(subcommand string) (*HelperCommand, error) {
	if !jjhelper.IsAllowedSubcommand(subcommand) {
		return nil, fmt.Errorf("unknown helper subcommand: %s", subcommand)
	}
	if m.helperBinary == "" {
		return nil, errors.New("helper binary path is not configured")
	}
	if _, err := os.Stat(m.helperBinary); err != nil {
		return nil, fmt.Errorf("helper binary not found: %s", m.helperBinary)
	}

	args := make([]string, 0, len(m.helperPrefixArgs)+1)
	args = append(args, m.helperPrefixArgs...)
	args = append(args, subcommand)
	return &HelperCommand{
		Executable: m.helperBinary,
		Args:       args,
	}, nil
}

// isAllowedExecutable checks if the executable (and args, for the helper binary)
// is strictly whitelisted.
func (m *Manager) isAllowedExecutable(file string, args []string) (string, error) {
	cleanFile := filepath.Clean(file)

	// If the file path has no directory separators, it is a system binary command name
	if !strings.ContainsAny(file, `/\`) && filepath.Base(cleanFile) == cleanFile {
		if cleanFile == "jj" || cleanFile == "git" || cleanFile == "jj.exe" || cleanFile == "git.exe" {
			path, err := exec.LookPath(cleanFile)
			if err != nil {
				return "", fmt.Errorf("executable not found on PATH: %s", cleanFile)
			}
			return path, nil
		}
		return "", fmt.Errorf("execution forbidden: only jj, git, and jj-view helper subcommands are permitted: %s", file)
	}

	if m.testAllowedExec != "" && pathsMatch(cleanFile, m.testAllowedExec) {
		return canonicalPath(cleanFile), nil
	}

	if m.helperBinary != "" && pathsMatch(cleanFile, m.helperBinary) {
		if len(args) < len(m.helperPrefixArgs)+1 {
			return "", fmt.Errorf("execution forbidden: helper binary requires an allowed subcommand: %s", file)
		}
		for i, expected := range m.helperPrefixArgs {
			if args[i] != expected {
				return "", fmt.Errorf("execution forbidden: unexpected helper dispatch argument %q", args[i])
			}
		}
		subcommand := args[len(m.helperPrefixArgs)]
		if !jjhelper.IsAllowedSubcommand(subcommand) {
			return "", fmt.Errorf("execution forbidden: disallowed helper subcommand %q", subcommand)
		}
		return m.helperBinary, nil
	}

	return "", fmt.Errorf("execution forbidden: executable is not permitted: %s", file)
}

func isSafeEnvVar(key string) bool {
	upperKey := strings.ToUpper(key)
	for _, prefix := range blockedEnvPrefixes {
		if strings.HasPrefix(upperKey, prefix) || upperKey == prefix {
			return false
		}
	}
	return true
}

func envKeyLookup(key string) string {
	if runtime.GOOS == "windows" {
		return strings.ToUpper(key)
	}
	return key
}

// mergeSafeEnv merges allowed overrides into baseEnv, replacing any existing
// entries with the same key (case-insensitively on Windows) rather than
// appending duplicate keys behind the inherited values.
func mergeSafeEnv(baseEnv []string, overrides map[string]string) []string {
	if len(overrides) == 0 {
		result := make([]string, len(baseEnv))
		copy(result, baseEnv)
		return result
	}

	safeOverrides := make(map[string]string, len(overrides))
	for k, v := range overrides {
		if k == "" || strings.ContainsRune(k, '=') || !isSafeEnvVar(k) {
			continue
		}
		lk := envKeyLookup(k)
		safeOverrides[lk] = fmt.Sprintf("%s=%s", k, v)
	}
	if len(safeOverrides) == 0 {
		result := make([]string, len(baseEnv))
		copy(result, baseEnv)
		return result
	}

	result := make([]string, 0, len(baseEnv)+len(safeOverrides))
	applied := make(map[string]bool, len(safeOverrides))
	for _, entry := range baseEnv {
		eq := strings.IndexByte(entry, '=')
		if eq > 0 {
			lk := envKeyLookup(entry[:eq])
			if replacement, ok := safeOverrides[lk]; ok {
				if !applied[lk] {
					result = append(result, replacement)
					applied[lk] = true
				}
				continue
			}
		}
		result = append(result, entry)
	}
	for lk, replacement := range safeOverrides {
		if !applied[lk] {
			result = append(result, replacement)
		}
	}
	return result
}

// ExecFile executes a whitelisted process with the given parameters and context.
func (m *Manager) ExecFile(ctx context.Context, params ExecParams) (*ExecResult, error) {
	binPath, err := m.isAllowedExecutable(params.File, params.Args)
	if err != nil {
		return nil, err
	}

	execCtx := ctx
	if params.Timeout > 0 {
		var cancelTimeout context.CancelFunc
		execCtx, cancelTimeout = context.WithTimeout(ctx, time.Duration(params.Timeout)*time.Millisecond)
		defer cancelTimeout()
	}
	execCtx, cancelExec := context.WithCancel(execCtx)
	defer cancelExec()

	killGrace := m.killGrace
	if killGrace <= 0 {
		killGrace = defaultKillGrace
	}

	cmd := exec.CommandContext(execCtx, binPath, params.Args...)
	configureProcessGroup(cmd, killGrace)
	cleanupCancel := configureCancel(cmd, killGrace)
	defer cleanupCancel()

	if params.Cwd != "" {
		cmd.Dir = params.Cwd
	}

	// Setup environment, filtering out unsafe variables and replacing any
	// existing keys so POSIX getenv sees the override rather than the inherited value.
	cmd.Env = mergeSafeEnv(os.Environ(), params.Env)

	maxBuf := params.MaxBuffer
	if maxBuf <= 0 {
		maxBuf = defaultMaxBuffer
	} else if maxBuf > ceilingMaxBuffer {
		maxBuf = ceilingMaxBuffer
	}

	stdoutBuf := &limitedBuffer{limit: maxBuf, onOverflow: cancelExec}
	stderrBuf := &limitedBuffer{limit: maxBuf, onOverflow: cancelExec}
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	runErr := cmd.Run()

	stdoutStr := stdoutBuf.String()
	stderrStr := stderrBuf.String()

	exitCode := 0
	timedOut := false
	overflowed := stdoutBuf.Overflowed() || stderrBuf.Overflowed()
	if runErr != nil || overflowed {
		var exitErr *exec.ExitError
		if overflowed {
			// Always use exit code 1 and omit raw truncated streams so callers
			// surface the maxBuffer error message instead of up to 100 MiB of output.
			return &ExecResult{
					ExitCode: 1,
				}, &ProcessExitError{
					ExitCode: 1,
					Message:  fmt.Sprintf("Process %s stdout/stderr maxBuffer length (%d bytes) exceeded", params.File, maxBuf),
					TimedOut: false,
				}
		}
		if errors.Is(execCtx.Err(), context.DeadlineExceeded) {
			exitCode = 124
			timedOut = true
			stderrStr = "Process timed out\n" + stderrStr
		} else if errors.Is(execCtx.Err(), context.Canceled) {
			exitCode = 130
			stderrStr = "Process cancelled\n" + stderrStr
		} else if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = 1
		}

		return &ExecResult{
				Stdout:   stdoutStr,
				Stderr:   stderrStr,
				ExitCode: exitCode,
			}, &ProcessExitError{
				ExitCode: exitCode,
				Stdout:   stdoutStr,
				Stderr:   stderrStr,
				Message:  fmt.Sprintf("Process %s failed with exit code %d: %s", params.File, exitCode, strings.TrimSpace(stderrStr)),
				TimedOut: timedOut,
			}
	}

	return &ExecResult{
		Stdout:   stdoutStr,
		Stderr:   stderrStr,
		ExitCode: exitCode,
	}, nil
}

// limitedBuffer caps captured output per stream. Safe without a mutex only
// when distinct instances are assigned to cmd.Stdout and cmd.Stderr and read
// strictly after cmd.Run()/cmd.Wait() returns.
type limitedBuffer struct {
	buf        bytes.Buffer
	limit      int
	overflowed atomic.Bool
	onOverflow func()
}

func (b *limitedBuffer) Write(p []byte) (n int, err error) {
	if len(p) == 0 {
		return 0, nil
	}
	remaining := b.limit - b.buf.Len()
	if remaining <= 0 {
		if b.overflowed.CompareAndSwap(false, true) && b.onOverflow != nil {
			b.onOverflow()
		}
		return len(p), nil // discard overflow while cancellation terminates the process
	}
	if len(p) > remaining {
		_, _ = b.buf.Write(p[:remaining])
		if b.overflowed.CompareAndSwap(false, true) && b.onOverflow != nil {
			b.onOverflow()
		}
		return len(p), nil
	}
	return b.buf.Write(p)
}

func (b *limitedBuffer) Overflowed() bool {
	return b.overflowed.Load()
}

func (b *limitedBuffer) String() string {
	return b.buf.String()
}

var _ io.Writer = (*limitedBuffer)(nil)
