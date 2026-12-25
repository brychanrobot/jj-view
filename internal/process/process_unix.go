// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

//go:build !windows

package process

import (
	"errors"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

func configureProcessGroup(cmd *exec.Cmd, killGrace time.Duration) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = killGrace + time.Second
}

func configureCancel(cmd *exec.Cmd, killGrace time.Duration) func() {
	stop := make(chan struct{})
	var stopOnce sync.Once
	var cancelOnce sync.Once
	var wg sync.WaitGroup

	cleanup := func() {
		stopOnce.Do(func() { close(stop) })
		wg.Wait()
	}

	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		cancelOnce.Do(func() {
			pgid := cmd.Process.Pid
			if err := syscall.Kill(-pgid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
				_ = cmd.Process.Signal(syscall.SIGTERM)
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				timer := time.NewTimer(killGrace)
				defer timer.Stop()
				select {
				case <-stop:
					return
				case <-timer.C:
					// Re-check stop so cleanup returning cannot race with SIGKILL on a reused pgid.
					select {
					case <-stop:
						return
					default:
					}
					if err := syscall.Kill(-pgid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
						_ = cmd.Process.Kill()
					}
				}
			}()
		})
		return nil
	}

	return cleanup
}
