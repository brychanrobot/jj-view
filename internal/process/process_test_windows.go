// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

//go:build windows

package process

import (
	"os/exec"
	"strconv"
)

func isProcessAlive(_ int) bool {
	return false
}

func killProcessBestEffort(pid int) {
	_ = exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(pid)).Run()
}
