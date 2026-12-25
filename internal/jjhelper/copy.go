// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package jjhelper

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
)

func removeIfExists(target string) error {
	info, err := os.Lstat(target)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	// Clear read-only bit before unlinking on Windows while preserving execute bits
	// on directories in case Remove fails (e.g., non-empty directory).
	if info.Mode()&os.ModeSymlink == 0 && info.Mode()&0o200 == 0 {
		_ = os.Chmod(target, info.Mode().Perm()|0o200)
	}
	return os.Remove(target)
}

func copyFile(src, dest string) error {
	srcFile, err := os.Open(src)
	if err != nil {
		return fmt.Errorf("open source %q: %w", src, err)
	}
	defer srcFile.Close()

	srcInfo, err := srcFile.Stat()
	if err != nil {
		return fmt.Errorf("stat source %q: %w", src, err)
	}
	if srcInfo.IsDir() {
		return fmt.Errorf("source %q is a directory", src)
	}

	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return fmt.Errorf("create destination directory for %q: %w", dest, err)
	}

	// Unlink existing target so we never follow a symlink outside the destination
	// tree or fail when overwriting read-only (0o444) files materialized by jj.
	if err := removeIfExists(dest); err != nil {
		return fmt.Errorf("remove existing destination %q: %w", dest, err)
	}

	mode := (srcInfo.Mode() & 0o777) | 0o600
	dstFile, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return fmt.Errorf("create destination %q: %w", dest, err)
	}

	if _, err := io.Copy(dstFile, srcFile); err != nil {
		_ = dstFile.Close()
		_ = os.Remove(dest)
		return fmt.Errorf("copy %q to %q: %w", src, dest, err)
	}

	if err := dstFile.Close(); err != nil {
		_ = os.Remove(dest)
		return fmt.Errorf("close destination %q: %w", dest, err)
	}

	return nil
}

func writeEmptyFile(dest string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return fmt.Errorf("create directory for %q: %w", dest, err)
	}
	if err := removeIfExists(dest); err != nil {
		return fmt.Errorf("remove existing destination %q: %w", dest, err)
	}
	f, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return fmt.Errorf("create empty file %q: %w", dest, err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close empty file %q: %w", dest, err)
	}
	return nil
}

func copySymlink(src, dest string) error {
	target, err := os.Readlink(src)
	if err != nil {
		return fmt.Errorf("readlink %q: %w", src, err)
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return fmt.Errorf("create directory for symlink %q: %w", dest, err)
	}
	if err := removeIfExists(dest); err != nil {
		return fmt.Errorf("remove existing destination %q: %w", dest, err)
	}
	if err := os.Symlink(target, dest); err == nil {
		return nil
	} else if runtime.GOOS != "windows" {
		return fmt.Errorf("symlink %q -> %q: %w", dest, target, err)
	}

	// Windows without Developer Mode / symlink privilege: write the link target
	// text instead of following the symlink (matching jj's own representation so
	// external symlink targets are never copied into the sandbox).
	if err := os.WriteFile(dest, []byte(target), 0o644); err != nil {
		return fmt.Errorf("write symlink fallback %q: %w", dest, err)
	}
	return nil
}

func copyDir(src, dest string) error {
	info, err := os.Lstat(src)
	if errors.Is(err, os.ErrNotExist) {
		// Non-existent source (e.g., root commit left side) is a valid no-op.
		return nil
	}
	if err != nil {
		return fmt.Errorf("stat source dir %q: %w", src, err)
	}

	walkRoot := src
	if info.Mode()&os.ModeSymlink != 0 {
		targetInfo, statErr := os.Stat(src)
		if errors.Is(statErr, os.ErrNotExist) {
			return nil
		}
		if statErr != nil {
			return fmt.Errorf("stat symlinked source dir %q: %w", src, statErr)
		}
		if !targetInfo.IsDir() {
			return fmt.Errorf("source %q is not a directory", src)
		}
		resolved, evalErr := filepath.EvalSymlinks(src)
		if evalErr != nil {
			return fmt.Errorf("resolve symlinked source dir %q: %w", src, evalErr)
		}
		walkRoot = resolved
	} else if !info.IsDir() {
		return fmt.Errorf("source %q is not a directory", src)
	}

	if err := os.MkdirAll(dest, 0o755); err != nil {
		return fmt.Errorf("create destination dir %q: %w", dest, err)
	}

	return filepath.WalkDir(walkRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == walkRoot {
			return nil
		}
		rel, err := filepath.Rel(walkRoot, path)
		if err != nil {
			return err
		}
		dstPath := filepath.Join(dest, rel)

		if d.IsDir() {
			return os.MkdirAll(dstPath, 0o755)
		}
		if d.Type()&os.ModeSymlink != 0 {
			return copySymlink(path, dstPath)
		}
		if d.Type().IsRegular() {
			return copyFile(path, dstPath)
		}
		return nil
	})
}
