// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package jjhelper

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestUnknownAndMissingSubcommand(t *testing.T) {
	var stderr bytes.Buffer
	if code := Run(nil, &stderr); code != 1 {
		t.Fatalf("expected exit 1 for missing subcommand, got %d", code)
	}
	if !strings.Contains(stderr.String(), "missing subcommand") {
		t.Fatalf("unexpected stderr: %q", stderr.String())
	}

	stderr.Reset()
	if code := Run([]string{"not-a-command"}, &stderr); code != 1 {
		t.Fatalf("expected exit 1 for unknown subcommand, got %d", code)
	}
	if !strings.Contains(stderr.String(), "unknown subcommand") {
		t.Fatalf("unexpected stderr: %q", stderr.String())
	}
}

func TestIsAllowedSubcommand(t *testing.T) {
	for _, name := range []string{"batch-diff", "batch-edit", "conflict-capture"} {
		if !IsAllowedSubcommand(name) {
			t.Errorf("expected %q to be allowed", name)
		}
	}
	for _, name := range []string{"", "__helper", "update", "config", "../batch-diff"} {
		if IsAllowedSubcommand(name) {
			t.Errorf("expected %q to be rejected", name)
		}
	}
}

func TestBatchDiffCopiesTreesBinaryHiddenAndWritesMarker(t *testing.T) {
	tmp := t.TempDir()
	left := filepath.Join(tmp, "left")
	right := filepath.Join(tmp, "right")
	outLeft := filepath.Join(tmp, "outLeft")
	outRight := filepath.Join(tmp, "outRight")

	if err := os.MkdirAll(filepath.Join(left, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(right, ".hidden"), 0o755); err != nil {
		t.Fatal(err)
	}

	binaryPayload := []byte{0x00, 0x1A, 0xFF, 0x00, 'b', 'i', 'n', 0x1A}
	if err := os.WriteFile(filepath.Join(left, "nested", "l.bin"), binaryPayload, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(right, ".hidden", "r.txt"), []byte("right-hidden"), 0o644); err != nil {
		t.Fatal(err)
	}

	var stderr bytes.Buffer
	code := Run([]string{"batch-diff", left, right, outLeft, outRight}, &stderr)
	if code != 1 {
		t.Fatalf("expected batch-diff to exit 1, got %d (stderr: %s)", code, stderr.String())
	}
	if stderr.Len() != 0 {
		t.Fatalf("expected empty stderr, got %q", stderr.String())
	}

	gotLeft, err := os.ReadFile(filepath.Join(outLeft, "nested", "l.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotLeft, binaryPayload) {
		t.Fatalf("binary payload mismatch: got %v, want %v", gotLeft, binaryPayload)
	}
	if info, err := os.Stat(filepath.Join(outLeft, "nested", "l.bin")); err != nil {
		t.Fatalf("stat copied file failed: %v", err)
	} else if info.Mode()&0o200 == 0 {
		t.Fatalf("expected copied file to be writable for cleanup, mode=%v", info.Mode())
	}

	gotRight, err := os.ReadFile(filepath.Join(outRight, ".hidden", "r.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if string(gotRight) != "right-hidden" {
		t.Fatalf("unexpected right file content: %q", string(gotRight))
	}
	if _, err := os.Stat(filepath.Join(outRight, ".complete")); err != nil {
		t.Fatalf("expected .complete marker: %v", err)
	}
	// Must not nest source dir names inside outRight.
	if _, err := os.Stat(filepath.Join(outRight, "right")); !os.IsNotExist(err) {
		t.Fatalf("unexpected nested source dir inside outRight: err=%v", err)
	}
}

func TestBatchDiffMissingLeftAndBlockingOutRight(t *testing.T) {
	tmp := t.TempDir()
	missingLeft := filepath.Join(tmp, "does-not-exist")
	right := filepath.Join(tmp, "right")
	outLeft := filepath.Join(tmp, "outLeft")
	outRight := filepath.Join(tmp, "outRight")

	if err := os.MkdirAll(right, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(right, "f.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}

	var stderr bytes.Buffer
	code := Run([]string{"batch-diff", missingLeft, right, outLeft, outRight}, &stderr)
	if code != 1 {
		t.Fatalf("expected exit 1, got %d", code)
	}
	if _, err := os.Stat(filepath.Join(outRight, ".complete")); err != nil {
		t.Fatalf("expected .complete marker when left is missing (root commit): %v", err)
	}

	// Blocking regular file prevents .complete creation.
	blocker := filepath.Join(tmp, "blocker")
	if err := os.WriteFile(blocker, []byte("block"), 0o444); err != nil {
		t.Fatal(err)
	}
	stderr.Reset()
	code = Run([]string{"batch-diff", missingLeft, right, filepath.Join(tmp, "outLeft2"), blocker}, &stderr)
	if code != 1 {
		t.Fatalf("expected exit 1, got %d", code)
	}
	if stderr.Len() == 0 {
		t.Fatal("expected diagnostic on stderr when outRight is blocked")
	}
	if _, err := os.Stat(filepath.Join(blocker, ".complete")); err == nil {
		t.Fatal("expected no .complete marker when outRight copy fails")
	}
}

func TestBatchDiffPreservesSymlinksPOSIX(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink test")
	}
	tmp := t.TempDir()
	left := filepath.Join(tmp, "left")
	right := filepath.Join(tmp, "right")
	outLeft := filepath.Join(tmp, "outLeft")
	outRight := filepath.Join(tmp, "outRight")

	if err := os.MkdirAll(left, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(right, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("target/file.txt", filepath.Join(right, "link")); err != nil {
		t.Fatal(err)
	}

	var stderr bytes.Buffer
	if code := Run([]string{"batch-diff", left, right, outLeft, outRight}, &stderr); code != 1 {
		t.Fatalf("expected exit 1, got %d", code)
	}
	if stderr.Len() != 0 {
		t.Fatalf("unexpected stderr: %q", stderr.String())
	}
	target, err := os.Readlink(filepath.Join(outRight, "link"))
	if err != nil {
		t.Fatalf("expected symlink in outRight: %v", err)
	}
	if target != "target/file.txt" {
		t.Fatalf("unexpected symlink target: %q", target)
	}
}

func TestBatchEditPositionalAndManifestWithSpecialCharsAndBinary(t *testing.T) {
	tmp := t.TempDir()
	left := filepath.Join(tmp, "left")
	right := filepath.Join(tmp, "right")
	if err := os.MkdirAll(left, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(right, 0o755); err != nil {
		t.Fatal(err)
	}

	src1 := filepath.Join(tmp, "src1")
	src2 := filepath.Join(tmp, "src2")
	bin := []byte{0x00, 0x01, 0x1A, 0xFE, 0xFF, 0x00}
	if err := os.WriteFile(src1, bin, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src2, []byte("text"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Pre-create read-only destination to verify overwrite works.
	existing := filepath.Join(right, "readonly.txt")
	if err := os.WriteFile(existing, []byte("old"), 0o444); err != nil {
		t.Fatal(err)
	}

	// Positional mode
	var stderr bytes.Buffer
	if code := Run([]string{"batch-edit", left, right, src1, "nested/a.bin", src2, "readonly.txt"}, &stderr); code != 0 {
		t.Fatalf("batch-edit positional failed (code %d): %s", code, stderr.String())
	}
	gotBin, err := os.ReadFile(filepath.Join(right, "nested", "a.bin"))
	if err != nil || !bytes.Equal(gotBin, bin) {
		t.Fatalf("positional binary mismatch: got=%v err=%v", gotBin, err)
	}
	gotRO, err := os.ReadFile(existing)
	if err != nil || string(gotRO) != "text" {
		t.Fatalf("readonly overwrite failed: got=%q err=%v", string(gotRO), err)
	}

	// Manifest mode with cmd.exe metacharacters and spaces.
	specialDest := "dir with spaces/a&b%c!d^e'f.bin"
	manifestPath := filepath.Join(tmp, "manifest.json")
	manifestData, err := json.Marshal(batchEditManifest{
		Files: []batchEditEntry{{Src: src1, Dest: specialDest}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifestPath, manifestData, 0o644); err != nil {
		t.Fatal(err)
	}

	stderr.Reset()
	if code := Run([]string{"batch-edit", left, right, "--manifest", manifestPath}, &stderr); code != 0 {
		t.Fatalf("batch-edit manifest failed (code %d): %s", code, stderr.String())
	}
	gotSpecial, err := os.ReadFile(filepath.Join(right, filepath.FromSlash(specialDest)))
	if err != nil || !bytes.Equal(gotSpecial, bin) {
		t.Fatalf("manifest special-char copy failed: got=%v err=%v", gotSpecial, err)
	}
}

func TestBatchEditRejectsPathEscapeAndSymlinkEscape(t *testing.T) {
	tmp := t.TempDir()
	left := filepath.Join(tmp, "left")
	right := filepath.Join(tmp, "right")
	if err := os.MkdirAll(left, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(right, 0o755); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(tmp, "src")
	if err := os.WriteFile(src, []byte("payload"), 0o644); err != nil {
		t.Fatal(err)
	}

	escapeCases := []string{
		"",
		".",
		"..",
		"../outside.txt",
		"sub/../../outside.txt",
		"/etc/passwd",
		"sub/",
	}
	if runtime.GOOS == "windows" {
		escapeCases = append(escapeCases, `..\outside.txt`, `\Windows\System32\x`, `C:\evil.txt`, `c:relative.txt`, `sub\`)
	}
	for _, dest := range escapeCases {
		var stderr bytes.Buffer
		if code := Run([]string{"batch-edit", left, right, src, dest}, &stderr); code != 1 {
			t.Errorf("expected path escape %q to be rejected with exit 1, got %d", dest, code)
		}
	}

	// Empty right directory must be rejected rather than resolving to CWD.
	var emptyStderr bytes.Buffer
	if code := Run([]string{"batch-edit", left, "", src, "ok.txt"}, &emptyStderr); code != 1 {
		t.Fatalf("expected empty right dir to be rejected, got %d", code)
	}

	// Extra arguments after --manifest and missing "files" field must fail.
	var manifestStderr bytes.Buffer
	if code := Run([]string{"batch-edit", left, right, "--manifest", "m.json", "extra"}, &manifestStderr); code != 1 {
		t.Fatalf("expected extra args after --manifest to fail, got %d", code)
	}
	badManifest := filepath.Join(tmp, "bad-manifest.json")
	if err := os.WriteFile(badManifest, []byte(`{}`), 0o644); err != nil {
		t.Fatal(err)
	}
	manifestStderr.Reset()
	if code := Run([]string{"batch-edit", left, right, "--manifest", badManifest}, &manifestStderr); code != 1 {
		t.Fatalf("expected manifest missing files array to fail, got %d", code)
	}

	// Validation runs across all entries before any copy so a later bad entry
	// does not leave partial writes behind.
	var atomicStderr bytes.Buffer
	if code := Run([]string{"batch-edit", left, right, src, "should-not-exist.txt", src, "../escape.txt"}, &atomicStderr); code != 1 {
		t.Fatalf("expected mixed valid/invalid batch-edit to fail, got %d", code)
	}
	if _, err := os.Stat(filepath.Join(right, "should-not-exist.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected no partial write before validation failure, err=%v", err)
	}

	if runtime.GOOS != "windows" {
		// Literal backslashes in POSIX filenames must be preserved, not split into subdirs.
		backslashDest := `foo\bar.txt`
		var bsStderr bytes.Buffer
		if code := Run([]string{"batch-edit", left, right, src, backslashDest}, &bsStderr); code != 0 {
			t.Fatalf("expected POSIX backslash filename to succeed, got %d: %s", code, bsStderr.String())
		}
		if got, err := os.ReadFile(filepath.Join(right, backslashDest)); err != nil || string(got) != "payload" {
			t.Fatalf("POSIX backslash filename mismatch: got=%q err=%v", string(got), err)
		}

		// Intermediate directory symlink escape must be rejected without writing outside right.
		outsideDir := filepath.Join(tmp, "outside-dir")
		if err := os.MkdirAll(outsideDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(right, "symdir")); err != nil {
			t.Fatal(err)
		}
		var symDirStderr bytes.Buffer
		if code := Run([]string{"batch-edit", left, right, src, "symdir/evil.txt"}, &symDirStderr); code != 1 {
			t.Fatalf("expected intermediate symlink dir escape to be rejected, got %d", code)
		}
		if _, err := os.Stat(filepath.Join(outsideDir, "evil.txt")); !os.IsNotExist(err) {
			t.Fatalf("intermediate symlink dir allowed write outside right: err=%v", err)
		}

		// Leaf symlink inside right must be unlinked and replaced without touching target.
		outside := filepath.Join(tmp, "outside-target.txt")
		if err := os.WriteFile(outside, []byte("original"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(right, "sym.txt")); err != nil {
			t.Fatal(err)
		}
		var stderr bytes.Buffer
		if code := Run([]string{"batch-edit", left, right, src, "sym.txt"}, &stderr); code != 0 {
			t.Fatalf("expected symlink replacement to succeed, got %d: %s", code, stderr.String())
		}
		gotOutside, err := os.ReadFile(outside)
		if err != nil || string(gotOutside) != "original" {
			t.Fatalf("symlink target outside right was modified: got=%q err=%v", string(gotOutside), err)
		}
	}
}

func TestBatchDiffRemovesPreExistingCompleteMarkerOnFailure(t *testing.T) {
	tmp := t.TempDir()
	left := filepath.Join(tmp, "left")
	right := filepath.Join(tmp, "right")
	outLeft := filepath.Join(tmp, "outLeft")
	outRight := filepath.Join(tmp, "outRight")

	if err := os.MkdirAll(right, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outRight, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outRight, ".complete"), []byte("stale"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Make left a regular file so copyDir(left, outLeft) fails before copying right.
	if err := os.WriteFile(left, []byte("not-a-dir"), 0o644); err != nil {
		t.Fatal(err)
	}

	var stderr bytes.Buffer
	if code := Run([]string{"batch-diff", left, right, outLeft, outRight}, &stderr); code != 1 {
		t.Fatalf("expected exit 1, got %d", code)
	}
	if _, err := os.Stat(filepath.Join(outRight, ".complete")); !os.IsNotExist(err) {
		t.Fatalf("expected stale .complete marker to be removed on failure, err=%v", err)
	}
}

func TestConflictCaptureCopiesPresentAndTouchesMissingSides(t *testing.T) {
	tmp := t.TempDir()
	base := filepath.Join(tmp, "base.bin")
	left := filepath.Join(tmp, "left.txt")
	missingRight := filepath.Join(tmp, "missing-right.txt")
	out := filepath.Join(tmp, "out")

	baseBytes := []byte{0x00, 0x1A, 'B', 0xFF}
	if err := os.WriteFile(base, baseBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(left, []byte("left-side"), 0o644); err != nil {
		t.Fatal(err)
	}

	var stderr bytes.Buffer
	code := Run([]string{"conflict-capture", base, left, missingRight, out}, &stderr)
	if code != 1 {
		t.Fatalf("expected conflict-capture to exit 1, got %d (stderr: %s)", code, stderr.String())
	}
	if stderr.Len() != 0 {
		t.Fatalf("expected empty stderr, got %q", stderr.String())
	}

	gotBase, err := os.ReadFile(filepath.Join(out, "base"))
	if err != nil || !bytes.Equal(gotBase, baseBytes) {
		t.Fatalf("base mismatch: got=%v err=%v", gotBase, err)
	}
	gotLeft, err := os.ReadFile(filepath.Join(out, "left"))
	if err != nil || string(gotLeft) != "left-side" {
		t.Fatalf("left mismatch: got=%q err=%v", string(gotLeft), err)
	}
	gotRight, err := os.ReadFile(filepath.Join(out, "right"))
	if err != nil || len(gotRight) != 0 {
		t.Fatalf("expected empty right file for missing side, got=%q err=%v", string(gotRight), err)
	}
	if _, err := os.Stat(filepath.Join(out, ".complete")); err != nil {
		t.Fatalf("expected .complete marker: %v", err)
	}
}
