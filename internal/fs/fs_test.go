// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

package fs

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestSandboxIsolation(t *testing.T) {
	tempRepo, err := os.MkdirTemp("", "jj-view-fs-test")
	if err != nil {
		t.Fatalf("failed to create temp repo: %v", err)
	}
	defer os.RemoveAll(tempRepo)

	sm, err := NewSandboxManager(tempRepo)
	if err != nil {
		t.Fatalf("failed to create sandbox manager: %v", err)
	}

	// Paths inside repo are allowed
	validPath := filepath.Join(tempRepo, "test.txt")
	if _, err := sm.ValidatePath(validPath); err != nil {
		t.Fatalf("expected valid path inside repo, got: %v", err)
	}

	// Relative paths are resolved against repo root and allowed
	if _, err := sm.ValidatePath("sub/dir/test.txt"); err != nil {
		t.Fatalf("expected relative path to resolve inside repo, got: %v", err)
	}

	// Paths in sm.DaemonTempDir() are allowed
	validTemp := filepath.Join(sm.DaemonTempDir(), "some-temp-file.tmp")
	if _, err := sm.ValidatePath(validTemp); err != nil {
		t.Fatalf("expected path in sm.DaemonTempDir() to be allowed, got: %v", err)
	}

	// Arbitrary paths outside daemon temp dir in /tmp are rejected
	arbitraryTemp := filepath.Join(os.TempDir(), "arbitrary-other-user.tmp")
	if _, err := sm.ValidatePath(arbitraryTemp); err == nil {
		t.Fatalf("expected arbitrary path in /tmp outside daemon dir to be rejected, got nil")
	}

	// Arbitrary system paths outside sandbox are rejected
	forbiddenPath := "/etc/passwd"
	if runtime.GOOS == "windows" {
		if sysRoot := os.Getenv("SystemRoot"); sysRoot != "" {
			forbiddenPath = filepath.Join(sysRoot, "win.ini")
		} else {
			forbiddenPath = `C:\Windows\win.ini`
		}
	}
	if _, err := sm.ValidatePath(forbiddenPath); err == nil {
		t.Fatalf("expected forbidden path %s to be rejected, but it succeeded", forbiddenPath)
	}
	if runtime.GOOS == "windows" {
		if _, err := sm.ValidatePath("/etc/passwd"); err == nil {
			t.Fatalf("expected forbidden path /etc/passwd to be rejected, but it succeeded")
		}
	}

	// Path traversal with ../.. escaping sandbox is rejected
	traversalPath := filepath.Join(tempRepo, "../../../../../etc/passwd")
	if _, err := sm.ValidatePath(traversalPath); err == nil {
		t.Fatalf("expected traversal path %s to be rejected, but it succeeded", traversalPath)
	}
}

// Exists uses the non-symlink-resolving validation path, which verifies the
// parent directory stays inside the sandbox. For an allowed root the parent is
// outside by definition; that must not make the root itself report as absent,
// otherwise repository discovery walks every ancestor to "/" on each startup.
func TestExistsOnAllowedRoot(t *testing.T) {
	tempRepo, err := os.MkdirTemp("", "jj-view-fs-root-test")
	if err != nil {
		t.Fatalf("failed to create temp repo: %v", err)
	}
	defer os.RemoveAll(tempRepo)

	extraRoot, err := os.MkdirTemp("", "jj-view-fs-extra-root")
	if err != nil {
		t.Fatalf("failed to create extra root: %v", err)
	}
	defer os.RemoveAll(extraRoot)

	sm, err := NewSandboxManager(tempRepo)
	if err != nil {
		t.Fatalf("failed to create sandbox manager: %v", err)
	}
	sm.AddAllowedRoot(extraRoot)

	if !sm.Exists(tempRepo) {
		t.Fatalf("expected Exists(repoRoot) to be true")
	}
	if !sm.Exists(extraRoot) {
		t.Fatalf("expected Exists(addedRoot) to be true")
	}
	if sm.Exists(filepath.Dir(tempRepo)) {
		t.Fatalf("expected Exists(parent of root) to be false (outside sandbox)")
	}
	if _, err := sm.Lstat(tempRepo); err != nil {
		t.Fatalf("expected Lstat(repoRoot) to succeed, got: %v", err)
	}
}

func TestFileOperations(t *testing.T) {
	tempRepo, err := os.MkdirTemp("", "jj-view-fs-ops-test")
	if err != nil {
		t.Fatalf("failed to create temp repo: %v", err)
	}
	defer os.RemoveAll(tempRepo)

	sm, err := NewSandboxManager(tempRepo)
	if err != nil {
		t.Fatalf("failed to create sandbox manager: %v", err)
	}

	testFile := filepath.Join(tempRepo, "hello.txt")
	testData := []byte("Hello, JJ View!")

	// 1. WriteFile
	if err := sm.WriteFile(testFile, testData); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}

	// 2. Exists
	if !sm.Exists(testFile) {
		t.Fatalf("Exists returned false for written file")
	}

	// 3. ReadFile
	readData, err := sm.ReadFile(testFile)
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if string(readData) != string(testData) {
		t.Fatalf("ReadFile content mismatch: expected %q, got %q", string(testData), string(readData))
	}

	// 4. Stat
	st, err := sm.Stat(testFile)
	if err != nil {
		t.Fatalf("Stat failed: %v", err)
	}
	if !st.IsFile || st.IsDirectory {
		t.Fatalf("Stat unexpected file attributes: %+v", st)
	}
	if st.Size != int64(len(testData)) {
		t.Fatalf("Stat size mismatch: expected %d, got %d", len(testData), st.Size)
	}

	// 5. Mkdir & Readdir
	subDir := filepath.Join(tempRepo, "nested", "dir")
	if err := sm.Mkdir(subDir, true); err != nil {
		t.Fatalf("Mkdir failed: %v", err)
	}
	names, err := sm.Readdir(tempRepo)
	if err != nil {
		t.Fatalf("Readdir failed: %v", err)
	}
	if len(names) < 2 {
		t.Fatalf("expected at least 2 entries in readdir, got: %v", names)
	}

	// 6. Mkdtemp
	tmpSubDir, err := sm.Mkdtemp("test-prefix-")
	if err != nil {
		t.Fatalf("Mkdtemp failed: %v", err)
	}
	defer os.RemoveAll(tmpSubDir)
	if !sm.Exists(tmpSubDir) {
		t.Fatalf("created tmp dir does not exist")
	}

	// 7. Rm
	if err := sm.Rm(testFile, false, false); err != nil {
		t.Fatalf("Rm failed: %v", err)
	}
	if sm.Exists(testFile) {
		t.Fatalf("file still exists after Rm")
	}

	// Rm repository root must be forbidden
	if err := sm.Rm(tempRepo, true, false); err == nil {
		t.Fatal("expected error when trying to remove repoRoot, got nil")
	}
}

func TestRemoveAllowedRoot(t *testing.T) {
	tempRepo := t.TempDir()
	extraRoot := t.TempDir()

	sm, err := NewSandboxManager(tempRepo)
	if err != nil {
		t.Fatalf("failed to create sandbox manager: %v", err)
	}

	sm.AddAllowedRoot(extraRoot)
	if !sm.Exists(extraRoot) {
		t.Fatalf("expected extraRoot to be allowed after AddAllowedRoot")
	}

	// Removing extraRoot removes it from allowedRoots
	sm.RemoveAllowedRoot(extraRoot)
	if sm.Exists(extraRoot) {
		t.Fatalf("expected extraRoot to no longer be allowed after RemoveAllowedRoot")
	}

	// Attempting to remove repoRoot or daemonTempDir must be ignored
	sm.RemoveAllowedRoot(tempRepo)
	sm.RemoveAllowedRoot(sm.DaemonTempDir())

	if !sm.Exists(tempRepo) {
		t.Fatalf("expected repoRoot to remain allowed")
	}
	if !sm.Exists(sm.DaemonTempDir()) {
		t.Fatalf("expected daemonTempDir to remain allowed")
	}

	if runtime.GOOS != "windows" {
		symParent := t.TempDir()
		realParent := t.TempDir()
		linkParent := filepath.Join(symParent, "linked")
		if err := os.Symlink(realParent, linkParent); err != nil {
			t.Fatalf("symlink failed: %v", err)
		}
		realWs := filepath.Join(realParent, "ws")
		if err := os.MkdirAll(realWs, 0755); err != nil {
			t.Fatalf("mkdir realWs: %v", err)
		}
		linkWs := filepath.Join(linkParent, "ws")
		sm.AddAllowedRoot(linkWs)
		if err := os.RemoveAll(realWs); err != nil {
			t.Fatalf("remove realWs: %v", err)
		}
		// RemoveAllowedRoot with the symlinked path after deletion still removes canonical realWs
		sm.RemoveAllowedRoot(linkWs)
		for _, root := range sm.AllowedRoots() {
			if root == linkWs || root == realWs {
				t.Fatalf("expected %q and %q to be removed from AllowedRoots, got %v", linkWs, realWs, sm.AllowedRoots())
			}
		}

		// Conversely, RemoveAllowedRoot with the canonical path after deletion also removes the symlinked entry
		realWs2 := filepath.Join(realParent, "ws2")
		if err := os.MkdirAll(realWs2, 0755); err != nil {
			t.Fatalf("mkdir realWs2: %v", err)
		}
		linkWs2 := filepath.Join(linkParent, "ws2")
		sm.AddAllowedRoot(linkWs2)
		if err := os.RemoveAll(realWs2); err != nil {
			t.Fatalf("remove realWs2: %v", err)
		}
		sm.RemoveAllowedRoot(realWs2)
		for _, root := range sm.AllowedRoots() {
			if root == linkWs2 || root == realWs2 {
				t.Fatalf("expected %q and %q to be removed from AllowedRoots, got %v", linkWs2, realWs2, sm.AllowedRoots())
			}
		}
	}
}

func TestValidatePathSymlinkContainmentAndLexicalPrefix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	realBase := t.TempDir()
	realRepo := filepath.Join(realBase, "real-repo")
	if err := os.MkdirAll(filepath.Join(realRepo, "sub"), 0755); err != nil {
		t.Fatalf("mkdir realRepo: %v", err)
	}
	realFile := filepath.Join(realRepo, "sub", "file.txt")
	if err := os.WriteFile(realFile, []byte("ok"), 0644); err != nil {
		t.Fatalf("write realFile: %v", err)
	}

	// Simulate an ancestor symlink on the allowed root (like /var -> /private/var on macOS).
	aliasBase := t.TempDir()
	aliasLink := filepath.Join(aliasBase, "var-alias")
	if err := os.Symlink(realBase, aliasLink); err != nil {
		t.Fatalf("symlink aliasLink: %v", err)
	}
	aliasedRepo := filepath.Join(aliasLink, "real-repo")

	sm, err := NewSandboxManager(aliasedRepo)
	if err != nil {
		t.Fatalf("NewSandboxManager: %v", err)
	}

	aliasedFile := filepath.Join(aliasedRepo, "sub", "file.txt")
	got, err := sm.ValidatePath(aliasedFile)
	if err != nil {
		t.Fatalf("ValidatePath(%q) unexpected error: %v", aliasedFile, err)
	}
	if got != filepath.Clean(aliasedFile) {
		t.Fatalf("ValidatePath(%q) = %q, want lexical path %q preserved", aliasedFile, got, filepath.Clean(aliasedFile))
	}

	// An intermediate symlink inside the repo pointing outside the sandbox must be rejected
	// for both existing files and non-existent write targets.
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0644); err != nil {
		t.Fatalf("write outsideFile: %v", err)
	}
	escapeLink := filepath.Join(realRepo, "escape")
	if err := os.Symlink(outsideDir, escapeLink); err != nil {
		t.Fatalf("symlink escapeLink: %v", err)
	}

	if _, err := sm.ValidatePath(filepath.Join(aliasedRepo, "escape", "secret.txt")); err == nil {
		t.Fatalf("expected existing file through escaping intermediate symlink to be rejected")
	}
	if _, err := sm.ValidatePath(filepath.Join(aliasedRepo, "escape", "new-file.txt")); err == nil {
		t.Fatalf("expected non-existent file through escaping intermediate symlink to be rejected")
	}
}

func TestSandboxManager_XDGConfigHomeScopedToJJView(t *testing.T) {
	repoDir := t.TempDir()
	xdgConfig := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdgConfig)

	jjViewCfg := filepath.Join(xdgConfig, "jj-view", "config.json")
	unrelatedCfg := filepath.Join(xdgConfig, "gh", "hosts.yml")
	if err := os.MkdirAll(filepath.Dir(jjViewCfg), 0755); err != nil {
		t.Fatalf("mkdir jj-view: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(unrelatedCfg), 0755); err != nil {
		t.Fatalf("mkdir gh: %v", err)
	}
	if err := os.WriteFile(jjViewCfg, []byte("{}"), 0644); err != nil {
		t.Fatalf("write jjViewCfg: %v", err)
	}
	if err := os.WriteFile(unrelatedCfg, []byte("secret"), 0644); err != nil {
		t.Fatalf("write unrelatedCfg: %v", err)
	}

	sm, err := NewSandboxManager(repoDir)
	if err != nil {
		t.Fatalf("NewSandboxManager: %v", err)
	}
	if _, err := sm.ValidatePath(jjViewCfg); err != nil {
		t.Fatalf("expected XDG_CONFIG_HOME/jj-view/config.json to be allowed, got: %v", err)
	}
	if _, err := sm.ValidatePath(unrelatedCfg); err == nil {
		t.Fatalf("expected unrelated XDG_CONFIG_HOME/gh/hosts.yml to be rejected by sandbox")
	}

	// Exists must return false on non-ENOENT stat errors (e.g. ENOTDIR when traversing through a regular file).
	regularFile := filepath.Join(repoDir, "not-a-dir")
	if err := os.WriteFile(regularFile, []byte("x"), 0644); err != nil {
		t.Fatalf("write regularFile: %v", err)
	}
	if sm.Exists(filepath.Join(regularFile, "child")) {
		t.Fatalf("expected Exists to return false for path traversing through a regular file")
	}
}
