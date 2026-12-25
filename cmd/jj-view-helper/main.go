// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"os"

	"github.com/brychanrobot/jj-view/internal/jjhelper"
)

func main() {
	os.Exit(jjhelper.Run(os.Args[1:], os.Stderr))
}
