// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

//go:build windows

package process

import (
	"context"
	"os/exec"
	"strconv"
	"syscall"
	"time"
)

func configureProcessGroup(cmd *exec.Cmd, killGrace time.Duration) {
	cmd.WaitDelay = killGrace + time.Second
}

// configureCancel terminates the process tree on Windows using taskkill with a
// bounded 2s timeout (killGrace is unused because taskkill /F terminates forcibly).
func configureCancel(cmd *exec.Cmd, _ time.Duration) func() {
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		killCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		killCmd := exec.CommandContext(killCtx, "taskkill", "/T", "/F", "/PID", strconv.Itoa(cmd.Process.Pid))
		killCmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		if err := killCmd.Run(); err != nil {
			return cmd.Process.Kill()
		}
		return nil
	}
	return func() {}
}
