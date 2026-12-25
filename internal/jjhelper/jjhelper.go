// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package jjhelper

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	// HelperDispatchArg is the hidden subcommand name used when the standalone
	// jj-view binary dispatches helper invocations to itself.
	HelperDispatchArg = "__helper"

	SubcommandBatchDiff       = "batch-diff"
	SubcommandBatchEdit       = "batch-edit"
	SubcommandConflictCapture = "conflict-capture"

	completeMarkerName    = ".complete"
	completeMarkerContent = "done\n"
)

var allowedSubcommands = map[string]bool{
	SubcommandBatchDiff:       true,
	SubcommandBatchEdit:       true,
	SubcommandConflictCapture: true,
}

// IsAllowedSubcommand reports whether name is a recognized helper subcommand.
func IsAllowedSubcommand(name string) bool {
	return allowedSubcommands[name]
}

// Run executes a jj-view helper subcommand and returns its process exit code.
func Run(args []string, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(stderr, "jj-view-helper: missing subcommand")
		return 1
	}

	switch args[0] {
	case SubcommandBatchDiff:
		return runBatchDiff(args[1:], stderr)
	case SubcommandBatchEdit:
		return runBatchEdit(args[1:], stderr)
	case SubcommandConflictCapture:
		return runConflictCapture(args[1:], stderr)
	default:
		_, _ = fmt.Fprintf(stderr, "jj-view-helper: unknown subcommand %q\n", args[0])
		return 1
	}
}

// runBatchDiff copies left and right trees into outLeft and outRight, writes
// outRight/.complete only when both copies succeed, and always returns 1 so
// `jj diffedit` aborts without applying edits.
func runBatchDiff(args []string, stderr io.Writer) int {
	if len(args) != 4 {
		_, _ = fmt.Fprintf(stderr, "batch-diff: expected 4 arguments (left right outLeft outRight), got %d\n", len(args))
		return 1
	}
	left, right, outLeft, outRight := args[0], args[1], args[2], args[3]
	markerPath := filepath.Join(outRight, completeMarkerName)
	succeeded := false
	defer func() {
		if !succeeded {
			// Ensure a repo-tracked `.complete` file or directory cannot survive as a
			// false-positive sentinel when copying fails mid-way.
			_ = os.RemoveAll(markerPath)
		}
	}()

	if err := copyDir(left, outLeft); err != nil {
		_, _ = fmt.Fprintf(stderr, "batch-diff: failed to copy left tree: %v\n", err)
		return 1
	}
	if err := copyDir(right, outRight); err != nil {
		_, _ = fmt.Fprintf(stderr, "batch-diff: failed to copy right tree: %v\n", err)
		return 1
	}
	if err := os.MkdirAll(outRight, 0o755); err != nil {
		_, _ = fmt.Fprintf(stderr, "batch-diff: failed to prepare output directory: %v\n", err)
		return 1
	}
	if err := writeCompleteMarker(outRight, markerPath); err != nil {
		_, _ = fmt.Fprintf(stderr, "batch-diff: failed to write completion marker: %v\n", err)
		return 1
	}
	succeeded = true
	return 1
}

func writeCompleteMarker(outDir, markerPath string) error {
	if err := os.RemoveAll(markerPath); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(outDir, ".complete.tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.WriteString(completeMarkerContent); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	_ = os.Chmod(tmpPath, 0o644)
	if err := os.Rename(tmpPath, markerPath); err != nil {
		return err
	}
	cleanupTmp = false
	return nil
}

type batchEditManifest struct {
	Files []batchEditEntry `json:"files"`
}

type batchEditEntry struct {
	Src  string `json:"src"`
	Dest string `json:"dest"`
}

func hasWindowsDrivePrefix(p string) bool {
	if len(p) < 2 || p[1] != ':' {
		return false
	}
	c := p[0]
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func isContainedRel(rel string) bool {
	return rel != "" && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func isInsideRoot(realRoot, candidate string) bool {
	r := realRoot
	c := candidate
	if runtime.GOOS == "windows" {
		r = strings.ToLower(r)
		c = strings.ToLower(c)
	}
	rel, err := filepath.Rel(r, c)
	return err == nil && isContainedRel(rel)
}

func resolveSafeDestPath(realRight, dest string) (string, error) {
	if dest == "" {
		return "", errors.New("destination path cannot be empty")
	}
	if filepath.IsAbs(dest) || strings.HasPrefix(dest, "/") || strings.HasSuffix(dest, "/") {
		return "", fmt.Errorf("destination path must be a relative file path: %q", dest)
	}

	var cleanRel string
	if runtime.GOOS == "windows" {
		if filepath.VolumeName(dest) != "" || hasWindowsDrivePrefix(dest) ||
			strings.HasPrefix(dest, `\`) || strings.HasSuffix(dest, `\`) {
			return "", fmt.Errorf("destination path must be a relative file path: %q", dest)
		}
		cleanRel = filepath.Clean(filepath.FromSlash(strings.ReplaceAll(dest, `\`, "/")))
	} else {
		// Preserve literal backslashes in POSIX filenames (matching normalizeRepoSeparators).
		cleanRel = filepath.Clean(dest)
	}

	if cleanRel == "." || !isContainedRel(cleanRel) {
		return "", fmt.Errorf("destination path escapes target directory: %q", dest)
	}

	absDest := filepath.Join(realRight, cleanRel)
	if rel, err := filepath.Rel(realRight, absDest); err != nil || rel == "." || !isContainedRel(rel) {
		return "", fmt.Errorf("destination path escapes target directory: %q", dest)
	}

	// Reject symlinks/reparse points in every existing intermediate directory
	// component and verify the deepest existing ancestor resolves inside realRight.
	parentRel := filepath.Dir(cleanRel)
	deepestExisting := realRight
	if parentRel != "." {
		cur := realRight
		for _, segment := range strings.Split(parentRel, string(filepath.Separator)) {
			if segment == "" || segment == "." {
				continue
			}
			cur = filepath.Join(cur, segment)
			info, err := os.Lstat(cur)
			if errors.Is(err, os.ErrNotExist) {
				break
			}
			if err != nil {
				return "", fmt.Errorf("stat destination parent %q: %w", dest, err)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return "", fmt.Errorf("destination parent is a symlink: %q", dest)
			}
			if !info.IsDir() {
				return "", fmt.Errorf("destination parent is not a directory: %q", dest)
			}
			deepestExisting = cur
		}
	}

	realAncestor, err := filepath.EvalSymlinks(deepestExisting)
	if err != nil {
		return "", fmt.Errorf("resolve destination parent %q: %w", dest, err)
	}
	if !isInsideRoot(realRight, realAncestor) {
		return "", fmt.Errorf("destination path escapes target directory: %q", dest)
	}

	return absDest, nil
}

func parseBatchEditEntries(args []string) ([]batchEditEntry, error) {
	if len(args) > 0 && args[0] == "--manifest" {
		if len(args) != 2 {
			return nil, fmt.Errorf("expected exactly 1 path after --manifest, got %d", len(args)-1)
		}
		data, err := os.ReadFile(args[1])
		if err != nil {
			return nil, fmt.Errorf("read manifest %q: %w", args[1], err)
		}
		var manifest batchEditManifest
		if err := json.Unmarshal(data, &manifest); err != nil {
			return nil, fmt.Errorf("parse manifest %q: %w", args[1], err)
		}
		if manifest.Files == nil {
			return nil, fmt.Errorf("manifest %q missing \"files\" array", args[1])
		}
		return manifest.Files, nil
	}

	if len(args)%2 != 0 {
		return nil, fmt.Errorf("expected even number of src/dest arguments, got %d", len(args))
	}
	entries := make([]batchEditEntry, 0, len(args)/2)
	for i := 0; i < len(args); i += 2 {
		entries = append(entries, batchEditEntry{
			Src:  args[i],
			Dest: args[i+1],
		})
	}
	return entries, nil
}

type resolvedEditEntry struct {
	src     string
	dest    string
	absDest string
}

// runBatchEdit copies source files into relative paths within the right tree.
// Returns 0 on success so jj applies the edits, or 1 on any validation/copy error.
func runBatchEdit(args []string, stderr io.Writer) int {
	if len(args) < 2 {
		_, _ = fmt.Fprintf(stderr, "batch-edit: expected at least 2 arguments (left right ...), got %d\n", len(args))
		return 1
	}
	right := args[1]
	if right == "" {
		_, _ = fmt.Fprintln(stderr, "batch-edit: right directory cannot be empty")
		return 1
	}
	absRight, err := filepath.Abs(right)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "batch-edit: invalid right directory %q: %v\n", right, err)
		return 1
	}
	rightInfo, err := os.Stat(absRight)
	if err != nil || !rightInfo.IsDir() {
		_, _ = fmt.Fprintf(stderr, "batch-edit: right directory %q is not an accessible directory\n", right)
		return 1
	}
	realRight, err := filepath.EvalSymlinks(absRight)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "batch-edit: failed to resolve right directory %q: %v\n", right, err)
		return 1
	}

	entries, err := parseBatchEditEntries(args[2:])
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "batch-edit: %v\n", err)
		return 1
	}

	// Validate all destination paths before copying any file so a rejected entry
	// never leaves partial writes behind in right.
	resolved := make([]resolvedEditEntry, 0, len(entries))
	for _, entry := range entries {
		absDest, err := resolveSafeDestPath(realRight, entry.Dest)
		if err != nil {
			_, _ = fmt.Fprintf(stderr, "batch-edit: %v\n", err)
			return 1
		}
		resolved = append(resolved, resolvedEditEntry{
			src:     entry.Src,
			dest:    entry.Dest,
			absDest: absDest,
		})
	}

	for _, entry := range resolved {
		if err := copyFile(entry.src, entry.absDest); err != nil {
			_, _ = fmt.Fprintf(stderr, "batch-edit: failed to apply %q: %v\n", entry.dest, err)
			return 1
		}
	}
	return 0
}

func captureConflictSide(src, dest string) error {
	if src == "" {
		return writeEmptyFile(dest)
	}
	info, err := os.Stat(src)
	if errors.Is(err, os.ErrNotExist) {
		return writeEmptyFile(dest)
	}
	if err != nil {
		return fmt.Errorf("stat conflict side %q: %w", src, err)
	}
	if info.IsDir() {
		return fmt.Errorf("conflict side %q is a directory", src)
	}
	return copyFile(src, dest)
}

// runConflictCapture copies base, left, and right conflict files into output,
// writes output/.complete only when all three succeed, and always returns 1 so
// `jj resolve` does not mark the conflict resolved.
func runConflictCapture(args []string, stderr io.Writer) int {
	if len(args) != 4 || args[3] == "" {
		_, _ = fmt.Fprintf(stderr, "conflict-capture: expected 4 arguments (base left right output), got %d\n", len(args))
		return 1
	}
	base, left, right, output := args[0], args[1], args[2], args[3]

	if err := os.MkdirAll(output, 0o755); err != nil {
		_, _ = fmt.Fprintf(stderr, "conflict-capture: failed to create output directory: %v\n", err)
		return 1
	}

	sides := []struct {
		src  string
		name string
	}{
		{src: base, name: "base"},
		{src: left, name: "left"},
		{src: right, name: "right"},
	}
	for _, side := range sides {
		if err := captureConflictSide(side.src, filepath.Join(output, side.name)); err != nil {
			_, _ = fmt.Fprintf(stderr, "conflict-capture: failed to capture %s: %v\n", side.name, err)
			return 1
		}
	}

	markerPath := filepath.Join(output, completeMarkerName)
	if err := os.WriteFile(markerPath, []byte(completeMarkerContent), 0o644); err != nil {
		_, _ = fmt.Fprintf(stderr, "conflict-capture: failed to write completion marker: %v\n", err)
		return 1
	}
	return 1
}
