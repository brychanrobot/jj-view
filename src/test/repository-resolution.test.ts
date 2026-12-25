/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeForgeRegistry } from '../core/code-forge-registry';
import { NodeHostSystem } from '../core/host/node-host-system';
import { resolveRepository } from '../core/host/ui-helpers';
import type { JjRepository } from '../core/jj-repository';
import { JjRepositoryManager } from '../core/jj-repository-manager';
import { getSquashStorageDir } from '../core/squash-storage';
import { Uri } from '../core/uri-utils';
import { FakeHostEnvironment } from './fake-host-environment';
import { ScopedSymlink, ScopedTempDir } from './scoped-helpers';
import { TestRepo } from './test-repo';
import { createMockLogOutputChannel } from './test-utils';

describe('resolveRepository', () => {
    let repo: TestRepo;
    let repoManager: JjRepositoryManager;
    let resolvedRepo: JjRepository;
    let host: FakeHostEnvironment;

    beforeEach(async () => {
        repo = new TestRepo();
        repo.init();

        host = new FakeHostEnvironment(
            new NodeHostSystem({
                watcher: {
                    watch: async () => ({
                        unsubscribe: async () => {},
                    }),
                },
            }),
        );
        host.workspace.addFolder(Uri.file(repo.path));

        const codeForgeRegistry = new CodeForgeRegistry();
        const outputChannel = createMockLogOutputChannel({
            appendLine: () => {},
        });

        repoManager = new JjRepositoryManager(codeForgeRegistry, outputChannel, host);
        const registered = await repoManager.maybeRegisterRepositoryContainingUri(Uri.file(repo.path));
        if (!registered) {
            throw new Error('Failed to register repository');
        }
        resolvedRepo = registered;
    });

    afterEach(async () => {
        await repoManager.dispose();
        await repo.dispose();
    });

    it('resolves repository from SourceControlResourceState argument', () => {
        const mockState = { resourceUri: Uri.file(path.join(repo.path, 'file.txt')) };

        const result = resolveRepository(repoManager, { args: [mockState] });

        expect(result).toBe(resolvedRepo);
    });

    it('resolves repository from SourceControl object argument', () => {
        const mockSCM = { rootUri: Uri.file(repo.path) };

        const result = resolveRepository(repoManager, { args: [mockSCM] });

        expect(result).toBe(resolvedRepo);
    });

    it('resolves repository from active text editor when no arguments provided', () => {
        const activeUri = Uri.file(path.join(repo.path, 'other.txt'));

        const result = resolveRepository(repoManager, { activeUri });

        expect(result).toBe(resolvedRepo);
    });

    it('resolves repository from active custom jj-commit editor', () => {
        const commitUri = Uri.from({
            scheme: 'jj-commit',
            path: '/Commit:%20abc123',
            fragment: `changeId=abc12345&repoRoot=${encodeURIComponent(repo.path)}`,
        });

        const result = resolveRepository(repoManager, { activeUri: commitUri });

        expect(result).toBe(resolvedRepo);
    });

    it('falls back to focused repository when arg and active editor are not in any repository', () => {
        repoManager.setFocusedRepository(resolvedRepo);

        const result = resolveRepository(repoManager);

        expect(result).toBe(resolvedRepo);
    });

    it('returns undefined if no repository is resolved', () => {
        repoManager.setFocusedRepository(undefined);

        const result = resolveRepository(repoManager);

        expect(result).toBeUndefined();
    });

    it('resolves repository from SourceControlResourceState with nested symlinked directory (issue 348)', () => {
        // Test layout:
        // repo.path ($root)
        // ├── .jj/ (real directory)
        // ├── bazel-core -> targetDir (symlink to directory)
        // └── targetDir (real directory created by mkdtempSync)
        //     └── .jj -> repo.path/.jj (symlink to directory)

        // Create a target directory inside the repository
        using nestedDir = new ScopedTempDir(path.join(repo.path, 'jj-view-nested-'));
        const targetDir = nestedDir.path;

        const symlinkPath = path.join(repo.path, 'bazel-core');
        const jjSymlinkPath = path.join(targetDir, '.jj');

        // Create symlink: bazel-core -> targetDir
        using _link1 = new ScopedSymlink(symlinkPath, targetDir, 'dir');

        // Create symlink: targetDir/.jj -> repo.path/.jj
        using _link2 = new ScopedSymlink(jjSymlinkPath, path.join(repo.path, '.jj'), 'dir');

        // Resource URI is inside the symlink path
        const mockState = { resourceUri: Uri.file(path.join(symlinkPath, 'file.txt')) };

        const result = resolveRepository(repoManager, { args: [mockState] });

        expect(result).toBe(resolvedRepo);
    });

    it('resolves owning repository from { uri, lineNumber } editor/lineNumber/context args in multi-repo workspace', async () => {
        const secondRepo = new TestRepo();
        let registeredSecond: JjRepository | undefined;
        try {
            secondRepo.init();
            host.workspace.addFolder(Uri.file(secondRepo.path));
            registeredSecond = await repoManager.maybeRegisterRepositoryContainingUri(Uri.file(secondRepo.path));
            if (!registeredSecond) {
                throw new Error('Failed to register second repository');
            }

            repoManager.setFocusedRepository(resolvedRepo);
            const secondFileUri = Uri.file(path.join(secondRepo.path, 'nested', 'file.ts'));
            const result = resolveRepository(repoManager, {
                args: [{ uri: secondFileUri, lineNumber: 12 }],
            });

            expect(result).toBe(registeredSecond);
        } finally {
            await registeredSecond?.dispose();
            await secondRepo.dispose();
        }
    });

    it('resolves owning repository from SQUASH_MSG URI in multi-repo workspace and falls back for unrelated SQUASH_MSG', async () => {
        const secondRepo = new TestRepo();
        let registeredSecond: JjRepository | undefined;
        try {
            secondRepo.init();
            host.workspace.addFolder(Uri.file(secondRepo.path));
            registeredSecond = await repoManager.maybeRegisterRepositoryContainingUri(Uri.file(secondRepo.path));
            if (!registeredSecond) {
                throw new Error('Failed to register second repository');
            }

            repoManager.setFocusedRepository(registeredSecond);
            const repoASquashMsg = Uri.file(
                path.join(getSquashStorageDir(resolvedRepo.rootUri.fsPath, host.system?.fs?.tempDir), 'SQUASH_MSG'),
            );

            expect(resolveRepository(repoManager, { args: [repoASquashMsg], host })).toBe(resolvedRepo);
            expect(resolveRepository(repoManager, { args: [repoASquashMsg] })).toBe(resolvedRepo);
            expect(resolveRepository(repoManager, { activeUri: repoASquashMsg, host })).toBe(resolvedRepo);

            const unrelatedSquashMsg = Uri.file(path.join('/tmp', 'other', 'SQUASH_MSG'));
            expect(resolveRepository(repoManager, { args: [unrelatedSquashMsg], host })).toBe(registeredSecond);
            expect(resolveRepository(repoManager, { activeUri: unrelatedSquashMsg, host })).toBe(registeredSecond);
        } finally {
            await registeredSecond?.dispose();
            await secondRepo.dispose();
        }
    });
});
