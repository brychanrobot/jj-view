/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ProcessExecOptions, ProcessResult } from '../core/host/host-system';
import { NodeHostFs, NodeHostProcess, NodeHostSystem } from '../core/host/node-host-system';
import { JjProcessTracker } from '../core/jj-process-tracker';
import { JjWorkspaceSchema } from '../core/jj-schemas';
import { formatRootFileFileset, isImmutableCommitId, JjService, NO_OP_LOGGER } from '../core/jj-service';
import { normalizeDriveLetter } from '../core/uri-utils';
import { ScopedSymlink, ScopedTempDir } from './scoped-helpers';
import { buildGraph, ScopedTestRepo, TestRepo } from './test-repo';
import { exposePrivate } from './test-utils';

describe('JjService Unit Tests', () => {
    let jjService: JjService;
    let repo: TestRepo;

    beforeEach(() => {
        repo = new TestRepo();
        repo.init();

        jjService = new JjService(repo.path, NO_OP_LOGGER);
    });

    afterEach(async () => {
        await jjService.dispose();
    });

    test('getLog returns valid log entry', async () => {
        const [log] = await jjService.getLog({ revision: '@' });
        expect(log.change_id).toBeTruthy();
        expect(log.commit_id).toBeTruthy();
    });

    test('getLog caches entries by immutable commit_id on omitChanges and returns defensively cloned copies', async () => {
        repo.describe('test cache commit', '@');
        const [original] = await jjService.getLog({ revision: '@', omitChanges: true });
        expect(original.description.trim()).toBe('test cache commit');

        // Look up via commit_id (hits memory cache)
        const cachedByCommitId = await jjService.getLogEntry(original.commit_id);
        expect(cachedByCommitId).toBeDefined();
        expect(cachedByCommitId?.change_id).toBe(original.change_id);
        expect(cachedByCommitId?.commit_id).toBe(original.commit_id);

        // Verify defensive cloning: modifying returned entry does not mutate cached value
        if (cachedByCommitId) {
            cachedByCommitId.description = 'corrupted in memory';
        }
        const fresh = await jjService.getLogEntry(original.commit_id);
        expect(fresh?.description.trim()).toBe('test cache commit');
    });

    test('clearCache invalidates log entry cache and allows fresh retrieval', async () => {
        repo.describe('before clear', '@');
        const [initial] = await jjService.getLog({ revision: '@', omitChanges: true });
        expect(initial.description.trim()).toBe('before clear');

        // Looking up by commit_id hits cache
        const cached = await jjService.getLogEntry(initial.commit_id);
        expect(cached?.description.trim()).toBe('before clear');

        // clearCache empties memory cache
        await jjService.clearCache();
        const fresh = await jjService.getLogEntry(initial.commit_id);
        expect(fresh?.description.trim()).toBe('before clear');
    });

    test('runMutation automatically invalidates log entry cache', async () => {
        repo.describe('initial desc', '@');
        const [initial] = await jjService.getLog({ revision: '@', omitChanges: true });
        expect(initial.description.trim()).toBe('initial desc');

        // Describe via jjService (which runs as a mutation)
        await jjService.describe('mutated via jjService', '@');

        const updated = await jjService.getLogEntry(initial.change_id);
        expect(updated?.description.trim()).toBe('mutated via jjService');
    });

    test('getWorkingCopyChanges detects added file', async () => {
        repo.writeFile('new-file.txt', 'content');

        const changes = await jjService.getWorkingCopyChanges();
        expect(changes.length).toBe(1);
        expect(changes[0].path).toBe('new-file.txt');
        expect(changes[0].status).toBe('added');
    });

    test('getWorkingCopyChanges detects modified file', async () => {
        await buildGraph(repo, [
            { label: 'initial', description: 'initial', files: { 'file.txt': 'initial' } },
            { parents: ['initial'], files: { 'file.txt': 'modified' }, isCurrentWorkingCopy: true },
        ]);

        const changes = await jjService.getWorkingCopyChanges();
        expect(changes.length).toBe(1);
        expect(changes[0].path).toBe('file.txt');
        expect(changes[0].status).toBe('modified');
    });

    test('getWorkingCopyChanges handles empty working copy', async () => {
        repo.snapshot();
        const changes = await jjService.getWorkingCopyChanges();
        expect(changes.length).toBe(0);
    });

    test('getGitRoot returns valid path for git-backed repo and memoizes result', async () => {
        const gitRoot1 = await jjService.getGitRoot();
        expect(gitRoot1).toBeTruthy();
        expect(gitRoot1).toContain('.git');

        const gitRoot2 = await jjService.getGitRoot();
        expect(gitRoot2).toBe(gitRoot1);
    });

    test('concurrent getRepoRoot calls share a single jj root spawn', async () => {
        const tracker = new JjProcessTracker();
        const service = new JjService(repo.path, NO_OP_LOGGER, { processTracker: tracker });
        try {
            const roots = await Promise.all([service.getRepoRoot(), service.getRepoRoot(), service.getRepoRoot()]);
            expect(new Set(roots).size).toBe(1);
            expect(fs.realpathSync.native(roots[0])).toBe(fs.realpathSync.native(repo.path));

            const rootSpawns = tracker.getHistory().filter((task) => task.label === 'getRepoRoot');
            expect(rootSpawns).toHaveLength(1);

            // Memoized afterwards: no further spawn.
            await service.getRepoRoot();
            expect(tracker.getHistory().filter((task) => task.label === 'getRepoRoot')).toHaveLength(1);
        } finally {
            tracker.dispose();
        }
    });

    test('retains static root caches across clearCache(), toRepoRelative, getFileContent, and setFileContent cycles', async () => {
        const ids = await buildGraph(repo, [
            {
                label: 'parent',
                description: 'parent',
                files: { 'sub/file.txt': 'v1\n' },
            },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: { 'sub/file.txt': 'v2\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        const tracker = new JjProcessTracker();
        const realpathCalls: string[] = [];
        class CountingFs extends NodeHostFs {
            override async realpath(targetPath: string): Promise<string> {
                realpathCalls.push(targetPath);
                return super.realpath(targetPath);
            }
        }
        const subDir = path.join(repo.path, 'sub');
        const service = new JjService(subDir, NO_OP_LOGGER, {
            processTracker: tracker,
            system: new NodeHostSystem({ fs: new CountingFs() }),
        });
        const helpers = exposePrivate<JjServicePathHelpers>(service);

        try {
            // First resolution invokes jj root + root realpaths once
            expect(await helpers.toRepoRelative('file.txt')).toBe('sub/file.txt');
            expect(tracker.getHistory().filter((task) => task.label === 'getRepoRoot')).toHaveLength(1);
            const realpathsAfterWarmup = realpathCalls.length;
            expect(realpathsAfterWarmup).toBeGreaterThanOrEqual(1);

            // Subsequent read, mutation (auto clearCache), and explicit clearCache cycles reuse static roots
            expect(await service.getFileContent('file.txt', ids.parent.changeId)).toBe('v1\n');
            await service.setFileContent(ids.parent.changeId, 'file.txt', 'v1-updated\n');
            await service.clearCache();
            expect(await helpers.toRepoRelative('file.txt')).toBe('sub/file.txt');
            await service.clearCache();
            expect(await service.getFileContent('file.txt', ids.parent.changeId)).toBe('v1-updated\n');

            expect(tracker.getHistory().filter((task) => task.label === 'getRepoRoot')).toHaveLength(1);
            expect(realpathCalls).toHaveLength(realpathsAfterWarmup);
        } finally {
            tracker.dispose();
        }
    });

    test('recovers from transient getRepoRoot and workspace realpath failures', async () => {
        let failRoot = true;
        let rootCalls = 0;
        class FlakyRootProcess extends NodeHostProcess {
            override async execFile(
                file: string,
                args: readonly string[],
                options?: ProcessExecOptions,
            ): Promise<ProcessResult> {
                if (args.includes('root')) {
                    rootCalls++;
                    if (failRoot) {
                        throw new Error('transient jj root failure');
                    }
                }
                return super.execFile(file, args, options);
            }
        }

        let failRealpath = true;
        let workspaceRealpathCalls = 0;
        const normalizedRepoPath = normalizeDriveLetter(path.resolve(repo.path));
        class FlakyRealpathFs extends NodeHostFs {
            override async realpath(targetPath: string): Promise<string> {
                if (normalizeDriveLetter(path.resolve(targetPath)) === normalizedRepoPath) {
                    workspaceRealpathCalls++;
                    if (failRealpath) {
                        throw Object.assign(new Error('transient realpath failure'), { code: 'EIO' });
                    }
                }
                return super.realpath(targetPath);
            }
        }

        const service = new JjService(repo.path, NO_OP_LOGGER, {
            system: new NodeHostSystem({
                fs: new FlakyRealpathFs(),
                process: new FlakyRootProcess(),
            }),
        });
        const helpers = exposePrivate<JjServicePathHelpers>(service);

        // Concurrent failed getRepoRoot calls must not permanently poison the promise
        await expect(Promise.all([service.getRepoRoot(), service.getRepoRoot()])).rejects.toThrow(
            'transient jj root failure',
        );
        expect(rootCalls).toBe(1);

        failRoot = false;
        expect(await service.getRepoRoot()).toBeSameFsPath(repo.path);
        expect(rootCalls).toBe(2);
        await service.clearCache();
        expect(await service.getRepoRoot()).toBeSameFsPath(repo.path);
        expect(rootCalls).toBe(2);

        // Concurrent transient realpath(workspaceRoot) failure falls back gracefully without poisoning
        using outsideDir = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-flaky-outside-'));
        await Promise.all([
            helpers.toRelative(path.join(outsideDir.path, 'a.txt')),
            helpers.toRelative(path.join(outsideDir.path, 'b.txt')),
        ]);
        expect(workspaceRealpathCalls).toBe(1);

        // Next lookup retries realpath(workspaceRoot), succeeds, and caches across clearCache()
        failRealpath = false;
        await helpers.toRelative(path.join(outsideDir.path, 'c.txt'));
        expect(workspaceRealpathCalls).toBe(2);
        await service.clearCache();
        await helpers.toRelative(path.join(outsideDir.path, 'd.txt'));
        expect(workspaceRealpathCalls).toBe(2);
    });

    test('getRealRoots recovers from transient realpath(repoRoot) and interleaved workspaceReal recovery without poisoning', async () => {
        using tempContainer = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-realroots-race-'));
        const wsSymlink = path.join(tempContainer.path, 'ws-link');
        using _wsLink = new ScopedSymlink(wsSymlink, repo.path, process.platform === 'win32' ? 'junction' : 'dir');
        const subDir = path.join(wsSymlink, 'sub');
        fs.mkdirSync(path.join(repo.path, 'sub'), { recursive: true });

        // 1. Transient failure of realpath(repoRoot) does not poison _realRoots
        let failRepoReal = true;
        let repoRealCalls = 0;
        const normalizedRepoPath = normalizeDriveLetter(path.resolve(repo.path));
        class FlakyRepoRealFs extends NodeHostFs {
            override async realpath(targetPath: string): Promise<string> {
                if (normalizeDriveLetter(path.resolve(targetPath)) === normalizedRepoPath) {
                    repoRealCalls++;
                    if (failRepoReal) {
                        throw Object.assign(new Error('transient repoRoot realpath error'), { code: 'EIO' });
                    }
                }
                return super.realpath(targetPath);
            }
        }

        const retryService = new JjService(subDir, NO_OP_LOGGER, {
            system: new NodeHostSystem({ fs: new FlakyRepoRealFs() }),
        });
        const retryHelpers = exposePrivate<JjServicePathHelpers>(retryService);

        expect(await retryHelpers.toRepoRelative('file.txt')).toBe('sub/file.txt');
        expect(repoRealCalls).toBe(1);

        failRepoReal = false;
        expect(await retryHelpers.toRepoRelative('file.txt')).toBe('sub/file.txt');
        expect(repoRealCalls).toBe(2);
        await retryService.clearCache();
        expect(await retryHelpers.toRepoRelative('file.txt')).toBe('sub/file.txt');
        expect(repoRealCalls).toBe(2);

        // 2. Interleaved TOCTOU race: getWorkspaceReal() fails initially in getRealRoots(),
        //    then succeeds via concurrent toRelative() while realpath(repoRoot) is pending;
        //    _realRoots must NOT cache the stale fallback wsSymlink.
        let failSubReal = true;
        let pauseRepoReal = true;
        let releaseRepoReal!: () => void;
        const repoRealPaused = new Promise<void>((resolve) => {
            releaseRepoReal = resolve;
        });
        let enterRepoReal!: () => void;
        const repoRealEntered = new Promise<void>((resolve) => {
            enterRepoReal = resolve;
        });

        const normalizedSubDir = normalizeDriveLetter(path.resolve(subDir));
        class InterleavedFs extends NodeHostFs {
            override async realpath(targetPath: string): Promise<string> {
                const norm = normalizeDriveLetter(path.resolve(targetPath));
                if (norm === normalizedSubDir && failSubReal) {
                    throw Object.assign(new Error('transient subDir realpath error'), { code: 'EIO' });
                }
                if (norm === normalizedRepoPath && pauseRepoReal) {
                    enterRepoReal();
                    await repoRealPaused;
                }
                return super.realpath(targetPath);
            }
        }

        const raceService = new JjService(subDir, NO_OP_LOGGER, {
            system: new NodeHostSystem({ fs: new InterleavedFs() }),
        });
        const raceHelpers = exposePrivate<JjServicePathHelpers>(raceService);

        const pendingRepoRel = raceHelpers.toRepoRelative('file.txt');
        await repoRealEntered;

        // Concurrent toRelative() retries getWorkspaceReal() and succeeds before realpath(repoRoot) finishes
        failSubReal = false;
        expect(await raceHelpers.toRelative(path.join(repo.path, 'sub', 'file.txt'))).toBe('file.txt');

        pauseRepoReal = false;
        releaseRepoReal();

        expect(await pendingRepoRel).toBe('sub/file.txt');
        await raceService.clearCache();
        expect(await raceHelpers.toRepoRelative('file.txt')).toBe('sub/file.txt');
    });

    test('getRepoStorePath returns directory for main repo', async () => {
        const storePath = await jjService.getRepoStorePath();
        expect(fs.realpathSync.native(storePath)).toBe(fs.realpathSync.native(path.join(repo.path, '.jj', 'repo')));
        const stats = await fs.promises.lstat(storePath);
        expect(stats.isDirectory()).toBe(true);
    });

    test('getMainWorkspaceRoot returns same path for main repo', async () => {
        const mainRoot = await jjService.getMainWorkspaceRoot();
        expect(fs.realpathSync.native(mainRoot)).toBe(fs.realpathSync.native(repo.path));
    });

    test('repository discovery in secondary workspace', async () => {
        const secondRepo = repo.workspaceAdd('second_ws');
        const secondJj = new JjService(secondRepo.path, {
            info: () => {},
            warn: () => {},
            error: () => {},
            debug: () => {},
        });

        const storePath = await secondJj.getRepoStorePath();
        const mainRoot = await secondJj.getMainWorkspaceRoot();

        // Should point back to the original repo
        expect(fs.realpathSync.native(storePath)).toBe(fs.realpathSync.native(path.join(repo.path, '.jj', 'repo')));
        expect(fs.realpathSync.native(mainRoot)).toBe(fs.realpathSync.native(repo.path));
    });

    test('supplies JJ_VIEW_EXTENSION environment variable', async () => {
        // Write a conditional config that changes the default log revset
        // only when JJ_VIEW_EXTENSION=1 is present in the environment.
        // Modern jj stores repo configs outside the repo for security,
        // so we must query the path dynamically.
        const configPath = cp
            .execFileSync('jj', ['config', 'path', '--repo'], { cwd: repo.path, encoding: 'utf-8' })
            .trim();
        const configContent = `
[[--scope]]
--when.environments = ["JJ_VIEW_EXTENSION=1"]
[--scope.revsets]
log = "none()"
`;
        // Append to existing config
        fs.appendFileSync(configPath, configContent, 'utf-8');

        // Verify that JjService picks up the environment variable by
        // checking the output of getLog without a revision (which uses revsets.log)
        repo.new(['@'], 'child');

        // JjService execution should use JJ_VIEW_EXTENSION=1, making revsets.log = "none()"
        const logs = await jjService.getLog();
        expect(logs.length).toBe(0);

        // TestRepo execution should NOT use JJ_VIEW_EXTENSION=1, making revsets.log = "@"
        const repoLogDesc = repo.getDescription('@');
        expect(repoLogDesc).toContain('child');
    });

    describe('new command', () => {
        test('creates a new change', async () => {
            const oldChangeId = repo.getChangeId('@');

            await jjService.new({ message: 'message' });

            const newChangeId = repo.getChangeId('@');
            const description = repo.getDescription('@');
            const parents = repo.getParents('@');

            expect(newChangeId).not.toBe(oldChangeId);
            expect(description).toContain('message');
            // Default `jj new` creates a child of the current working copy
            expect(parents[0]).toBe(oldChangeId);
        });

        test('workspaceAdd creates a new workspace', async () => {
            const wsPath = path.join(repo.path, 'new_ws');
            await jjService.workspaceAdd(wsPath, 'new_ws');

            expect(fs.existsSync(wsPath)).toBe(true);
            expect(fs.existsSync(path.join(wsPath, '.jj'))).toBe(true);

            // Verify it shows up in workspace list
            const workspaces = repo.listWorkspaces();
            expect(workspaces).toContain('new_ws');
        });

        test('getWorkspaceRoot returns correct paths', async () => {
            // 1. Current workspace
            const currentRoot = await jjService.getWorkspaceRoot();
            expect(fs.realpathSync.native(currentRoot)).toBe(fs.realpathSync.native(repo.path));

            // 2. Secondary workspace
            const wsPath = path.join(repo.path, 'ws_for_root');
            await jjService.workspaceAdd(wsPath, 'ws_for_root');
            const wsRoot = await jjService.getWorkspaceRoot('ws_for_root');
            expect(fs.realpathSync.native(wsRoot)).toBe(fs.realpathSync.native(wsPath));
        });

        test('workspaceForget removes workspace from tracking', async () => {
            const wsPath = path.join(repo.path, 'ws_to_forget');
            await jjService.workspaceAdd(wsPath, 'ws_to_forget');

            // Verify it exists in list
            let workspaces = repo.listWorkspaces();
            expect(workspaces).toContain('ws_to_forget');

            // Forget it
            await jjService.workspaceForget('ws_to_forget');

            // Verify it's gone from list
            workspaces = repo.listWorkspaces();
            expect(workspaces).not.toContain('ws_to_forget');

            // Directory should still exist (jj forget doesnt delete path)
            expect(fs.existsSync(wsPath)).toBe(true);
        });

        test('getWorkspaces returns all workspace names and target change IDs', async () => {
            await jjService.workspaceAdd(path.join(repo.path, 'ws1'), 'ws1');
            await jjService.workspaceAdd(path.join(repo.path, 'ws_colon'), 'ws:colon');
            await jjService.workspaceAdd(path.join(repo.path, 'ws-dash_under'), 'ws-dash_under');

            expect(repo.listWorkspaces().sort()).toEqual(['default', 'ws-dash_under', 'ws1', 'ws:colon']);

            const workspaces = await jjService.getWorkspaces();
            expect(workspaces.map((w) => w.name).sort()).toEqual(['default', 'ws-dash_under', 'ws1', 'ws:colon']);
            for (const ws of workspaces) {
                expect(ws.change_id).toMatch(/^[k-z]{32}$/);
                expect(ws.change_id_shortest).toBeTruthy();
                expect(ws.change_id?.startsWith(ws.change_id_shortest ?? '')).toBe(true);
            }

            expect(JjWorkspaceSchema.parse({ name: 'stale', path: null })).toEqual({ name: 'stale', path: '' });
        });

        test('creates a new change with parent', async () => {
            // Create a specific parent to anchor on
            repo.describe('target parent');
            const parentChangeId = repo.getChangeId('@');

            // Move somewhere else first to ensure we are jumping
            repo.new(['root()'], 'unrelated');

            await jjService.new({ parents: [parentChangeId] });

            const parents = repo.getParents('@');
            expect(parents[0]).toBe(parentChangeId);
        });

        test('creates a new change with message and parent', async () => {
            repo.describe('target parent');
            const parentChangeId = repo.getChangeId('@');

            await jjService.new({ message: 'custom message', parents: [parentChangeId] });

            const description = repo.getDescription('@');
            const parents = repo.getParents('@');

            expect(description).toContain('custom message');
            expect(parents[0]).toBe(parentChangeId);
        });

        test('creates change inserted before', async () => {
            // Setup: Parent -> Child
            const ids = await buildGraph(repo, [
                {
                    label: 'Parent',
                    description: 'Parent',
                },
                {
                    label: 'Child',
                    parents: ['Parent'],
                    description: 'Child',
                    isCurrentWorkingCopy: true,
                },
            ]);
            // Insert 'Middle' before 'Child'
            // Expected DAG: Parent -> Middle -> Child
            // Also, 'jj new --before' should move @ to the new commit.
            const middleId = await jjService.new({ message: 'Middle', insertBefore: [ids.Child.changeId] });

            // 1. Verify Middle's parent is Parent
            const middleParents = repo.getParents(middleId);
            expect(middleParents).toContain(ids.Parent.changeId);

            // 2. Verify Child's parent is now Middle
            const childParents = repo.getParents(ids.Child.changeId);
            expect(childParents).toContain(middleId);

            // 3. Verify @ is at Middle
            const workingCopyId = repo.getWorkingCopyId();
            expect(workingCopyId).toBe(middleId);
        });

        test('creates a new change with multiple parents (merge)', async () => {
            // Setup:
            // Parent1
            // Parent2
            const ids = await buildGraph(repo, [
                { label: 'p1', description: 'parent 1' },
                { label: 'p2', description: 'parent 2', isCurrentWorkingCopy: true },
            ]);

            const p1Id = ids.p1.changeId;
            const p2Id = ids.p2.changeId;

            // Create merge commit on top of p1 and p2
            await jjService.new({ message: 'merge commit', parents: [p1Id, p2Id] });

            const description = repo.getDescription('@');
            const parents = repo.getParents('@');

            expect(description).toContain('merge commit');
            expect(parents.length).toBe(2);

            // Verify parent IDs
            expect(parents).toContain(p1Id);
            expect(parents).toContain(p2Id);
        });

        test('creates change inserted before multiple revisions', async () => {
            // Setup: Parent -> Child1
            //               -> Child2
            const ids = await buildGraph(repo, [
                { label: 'parent', description: 'parent' },
                { label: 'child1', parents: ['parent'], description: 'child1' },
                { label: 'child2', parents: ['parent'], description: 'child2' },
            ]);

            // Insert 'Middle' before Child1 and Child2
            // Expected DAG: Parent -> Middle -> Child1
            //                            -> Child2
            const middleId = await jjService.new({
                message: 'Middle',
                insertBefore: [ids.child1.changeId, ids.child2.changeId],
            });

            // 1. Verify Middle's parent is Parent
            const middleParents = repo.getParents(middleId);
            expect(middleParents).toContain(ids.parent.changeId);

            // 2. Verify Child1 and Child2 both have Middle as parent
            const c1Parents = repo.getParents(ids.child1.changeId);
            const c2Parents = repo.getParents(ids.child2.changeId);

            expect(c1Parents).toContain(middleId);
            expect(c2Parents).toContain(middleId);

            // 3. Verify @ is at Middle
            const workingCopyId = repo.getWorkingCopyId();
            expect(workingCopyId).toBe(middleId);
        });

        test('creates change inserted after', async () => {
            // Setup: Parent -> Child
            const ids = await buildGraph(repo, [
                { label: 'Parent', description: 'Parent' },
                { label: 'Child', parents: ['Parent'], description: 'Child', isCurrentWorkingCopy: true },
            ]);

            // Insert 'Middle' after 'Parent'
            // Expected DAG: Parent -> Middle -> Child
            const middleId = await jjService.new({ message: 'Middle', insertAfter: [ids.Parent.changeId] });

            // 1. Verify Middle's parent is Parent
            const middleParents = repo.getParents(middleId);
            expect(middleParents).toContain(ids.Parent.changeId);

            // 2. Verify Child's parent is now Middle
            const childParents = repo.getParents(ids.Child.changeId);
            expect(childParents).toContain(middleId);
            // Child no longer has Parent directly
            expect(childParents).not.toContain(ids.Parent.changeId);

            // 3. Verify @ is at Middle
            const workingCopyId = repo.getWorkingCopyId();
            expect(workingCopyId).toBe(middleId);
        });

        test('creates change inserted after multiple revisions', async () => {
            // Setup: P1 -> Child1
            //        P2 -> Child2
            const ids = await buildGraph(repo, [
                { label: 'root', description: 'root' },
                { label: 'P1', parents: ['root'], description: 'P1' },
                { label: 'P2', parents: ['root'], description: 'P2' },
                { label: 'Child1', parents: ['P1'], description: 'Child1' },
                { label: 'Child2', parents: ['P2'], description: 'Child2', isCurrentWorkingCopy: true },
            ]);

            // Insert 'Middle' after P1 and P2
            // Expected DAG: P1 -> Middle -> Child1
            //               P2 -/        \-> Child2
            const middleId = await jjService.new({
                message: 'Middle',
                insertAfter: [ids.P1.changeId, ids.P2.changeId],
            });

            // 1. Verify Middle's parents are P1 and P2
            const middleParents = repo.getParents(middleId);
            expect(middleParents).toContain(ids.P1.changeId);
            expect(middleParents).toContain(ids.P2.changeId);

            // 2. Verify Child1 and Child2's parent is now Middle
            const child1Parents = repo.getParents(ids.Child1.changeId);
            expect(child1Parents).toContain(middleId);
            expect(child1Parents).not.toContain(ids.P1.changeId);

            const child2Parents = repo.getParents(ids.Child2.changeId);
            expect(child2Parents).toContain(middleId);
            expect(child2Parents).not.toContain(ids.P2.changeId);
        });
    });

    test('new command creates a new change (integration)', async () => {
        const logBeforeChangeId = repo.getChangeId('@');
        await jjService.new({ message: 'test new change' });
        const logAfterChangeId = repo.getChangeId('@');

        expect(logAfterChangeId).not.toBe(logBeforeChangeId);
    });

    test('new command with parent creates change on parent (integration)', async () => {
        repo.describe('root');
        const rootChangeId = repo.getChangeId('@');

        // Create child 1
        repo.new(['@'], 'child1');

        // Create child 2 on root (fork)
        await jjService.new({ message: 'child2', parents: [rootChangeId] });

        const child2Parents = repo.getParents('@');
        const child2Desc = repo.getDescription('@');

        // Verify child2 parent is root
        expect(child2Parents[0]).toBe(rootChangeId);
        // Verify we switched to child2
        expect(child2Desc.trim()).toBe('child2');
    });

    test('describe command updates description', async () => {
        const description = 'test description update';
        await jjService.describe(description);

        const desc = repo.getDescription('@');
        expect(desc.trim()).toBe(description);
    });

    test('cat command returns file content', async () => {
        await buildGraph(repo, [
            { label: 'v1', description: 'v1', files: { 'file.txt': 'version 1' } },
            { parents: ['v1'], files: { 'file.txt': 'version 2' }, isCurrentWorkingCopy: true },
        ]);

        // cat @- should return "version 1"
        const content = await jjService.cat('file.txt', '@-');
        expect(content).toBe('version 1');
    });

    test('cat command preserves trailing newline', async () => {
        repo.writeFile('newline.txt', 'line\n');
        repo.describe('newline');

        const content = await jjService.cat('newline.txt', '@');
        expect(content).toBe('line\n');
    });

    test('restore command reverts changes', async () => {
        const filePath = path.join(repo.path, 'file.txt');
        await buildGraph(repo, [
            { label: 'initial', description: 'initial', files: { 'file.txt': 'initial' } },
            { parents: ['initial'], files: { 'file.txt': 'modified' }, isCurrentWorkingCopy: true },
        ]);
        await jjService.restore([filePath]);

        const content = fs.readFileSync(filePath, 'utf-8');
        expect(content).toBe('initial');
    });

    test('squash command moves changes to parent', async () => {
        const filePath = path.join(repo.path, 'file.txt');
        await buildGraph(repo, [
            { label: 'parent', description: 'parent', files: { 'file.txt': 'parent content' } },
            { parents: ['parent'], files: { 'file.txt': 'child content' }, isCurrentWorkingCopy: true },
        ]);

        // Squash changes back to parent
        await jjService.squashRevision({ paths: [filePath] });

        // Parent should now have "child content"
        const parentContent = repo.getFileContent('@-', 'file.txt');
        expect(parentContent).toBe('child content');

        // Working copy should be clean (or same as parent)
        const content = fs.readFileSync(filePath, 'utf-8');
        expect(content).toBe('child content');
    });

    test('squash command with revision moves changes to specified parent', async () => {
        // Setup: Root -> Parent -> Child
        const filePath = path.join(repo.path, 'squash-rev.txt');
        const ids = await buildGraph(repo, [
            { label: 'root', description: 'root', files: { 'squash-rev.txt': 'root' } },
            { label: 'parent', parents: ['root'], description: 'parent', files: { 'squash-rev.txt': 'parent' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: { 'squash-rev.txt': 'child' },
                isCurrentWorkingCopy: true,
            },
        ]);
        const parentId = ids.parent.changeId;
        const childId = ids.child.changeId;

        // Squash "child" revision into "parent" explicitly
        await jjService.squashRevision({ paths: [filePath], revision: childId });

        // Verify parent now has child content
        const parentContent = repo.getFileContent(parentId, 'squash-rev.txt');
        expect(parentContent).toBe('child');
    });

    test('squash command --from --into moves changes between arbitrary commits', async () => {
        // Setup: Root -> A -> B
        const newFileName = 'squash-new.txt';
        const newFilePath = path.join(repo.path, newFileName);

        const ids = await buildGraph(repo, [
            { label: 'root', description: 'root' },
            { label: 'A', parents: ['root'], description: 'A' },
            {
                label: 'B',
                parents: ['A'],
                description: 'B',
                files: { [newFileName]: 'new content' },
                isCurrentWorkingCopy: true,
            },
        ]);
        const rootId = ids.root.changeId;
        const bId = ids.B.changeId;

        // Squash 'new content' from B into Root directly
        await jjService.squashRevision({ paths: [newFilePath], revision: bId, intoRevision: rootId });

        // Root should now have the new file
        const rootContent = repo.getFileContent(rootId, newFileName);
        expect(rootContent).toBe('new content');
    });

    test('squash command --from --onto creates a new commit on top of specified target', async () => {
        // Setup: Root -> A -> B
        const ids = await buildGraph(repo, [
            { label: 'root', description: 'root' },
            { label: 'A', parents: ['root'], description: 'A' },
            {
                label: 'B',
                parents: ['root'],
                description: 'B changes',
                files: { 'onto-file.txt': 'onto content' },
            },
        ]);
        const aId = ids.A.changeId;
        const bId = ids.B.changeId;

        // Squash B onto A (creates a new commit with A as parent)
        await jjService.squashRevision({ revision: bId, ontoRevision: aId });

        // Get the newly created commit on top of A
        const children = repo.getChildren(aId);
        expect(children.length).toBeGreaterThan(0);
        const newCommitId = children[0];

        // Verify the file content was preserved in the new commit on top of A
        const newCommitContent = repo.getFileContent(newCommitId, 'onto-file.txt');
        expect(newCommitContent).toBe('onto content');

        // Verify its parent is A
        const parents = repo.getParents(newCommitId);
        expect(parents).toContain(aId);
    });

    test('squashRevision throws error when revision equals intoRevision or ontoRevision', async () => {
        await expect(jjService.squashRevision({ revision: 'rev1', intoRevision: 'rev1' })).rejects.toThrow(
            'Cannot squash revision into or onto itself.',
        );
        await expect(jjService.squashRevision({ revision: 'rev1', ontoRevision: 'rev1' })).rejects.toThrow(
            'Cannot squash revision into or onto itself.',
        );
    });

    test('squashRevision throws error when both intoRevision and ontoRevision are specified', async () => {
        await expect(
            jjService.squashRevision({ revision: 'rev1', intoRevision: 'rev2', ontoRevision: 'rev3' }),
        ).rejects.toThrow('Cannot specify both intoRevision and ontoRevision.');
    });

    test('squash without paths squashes entire commit', async () => {
        // Setup: Parent -> Child
        await buildGraph(repo, [
            { label: 'parent', description: 'parent' },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: { 'f1.txt': 'child1', 'f2.txt': 'child2' },
                isCurrentWorkingCopy: true,
            },
        ]);

        // Squash everything into parent
        await jjService.squashRevision();

        const content1 = repo.getFileContent('@-', 'f1.txt');
        const content2 = repo.getFileContent('@-', 'f2.txt');

        expect(content1).toBe('child1');
        expect(content2).toBe('child2');
    });

    test('absorb command moves changes to mutable parent', async () => {
        const fileName = 'absorb.txt';
        await buildGraph(repo, [
            { label: 'parent', description: 'parent', files: { [fileName]: 'line1\nline2\n' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                // Modify line 2. jj absorb should figure out it belongs to parent
                files: { [fileName]: 'line1\nline2 modified\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        // Absorb changes from working copy into parent
        await jjService.absorb();

        // Verify parent has the change
        const parentContent = repo.getFileContent('@-', fileName);
        expect(parentContent).toBe('line1\nline2 modified\n');

        // Verify working copy is clean (same as parent)
        const childContent = repo.readFile(fileName);
        expect(childContent).toBe('line1\nline2 modified\n');
    });

    test('absorb command from specific revision', async () => {
        const fileName = 'absorb-rev.txt';
        const ids = await buildGraph(repo, [
            { label: 'root', description: 'root', files: { [fileName]: 'base\n' } },
            {
                label: 'A', // Mutable parent
                parents: ['root'],
                description: 'A',
                files: { [fileName]: 'base\nlineA\n' },
            },
            {
                label: 'B', // Source of change
                parents: ['A'],
                description: 'B',
                files: { [fileName]: 'base\nlineA modified\n' },
            },
            {
                label: 'C', // Working copy
                parents: ['B'],
                description: 'C',
                isCurrentWorkingCopy: true,
            },
        ]);

        // Absorb changes from B into A
        // B modifies lineA which was introduced in A.
        await jjService.absorb({ fromRevision: ids.B.changeId });

        // Verify A has the change
        const contentA = repo.getFileContent(ids.A.changeId, fileName);
        expect(contentA).toBe('base\nlineA modified\n');

        // B should be empty of changes but still exist as it has a description
        const contentB = repo.getFileContent(ids.B.changeId, fileName);
        expect(contentB).toBe('base\nlineA modified\n');
    });

    test('getChildren returns correct children', async () => {
        // Setup: Parent -> Child1
        //                -> Child2
        const ids = await buildGraph(repo, [
            { label: 'parent', description: 'parent' },
            { label: 'child1', parents: ['parent'], description: 'child1' },
            {
                label: 'child2',
                parents: ['parent'],
                description: 'child2',
            },
        ]);
        const parentId = ids.parent.changeId;

        const children = await jjService.getChildren(parentId);
        expect(children.length).toBe(2);
    });

    test('getLog parses parents correctly', async () => {
        // Create a parent commit
        repo.describe('parent');
        repo.new(['@'], 'child');

        const [logEntry] = await jjService.getLog({ revision: '@' });
        expect(logEntry.parents).toBeDefined();
        expect(Array.isArray(logEntry.parents)).toBe(true);
        expect(logEntry.parents.length).toBeGreaterThan(0);

        // Check structure of parents
        const parent = logEntry.parents[0];

        expect(typeof parent).toBe('object');
        expect(parent).toHaveProperty('commit_id');
        expect(parent).toHaveProperty('change_id');
        expect(parent).toHaveProperty('is_immutable');
    });

    test('squashRevision with paths moves changes to child', async () => {
        const file1 = 'file1.txt';
        const file2 = 'file2.txt';
        const filePath1 = path.join(repo.path, file1);

        await buildGraph(repo, [
            {
                label: 'grandparent',
                description: 'grandparent',
                files: { [file1]: 'base1\n', [file2]: 'base2\n' },
            },
            {
                label: 'parent',
                parents: ['grandparent'],
                description: 'parent',
                files: { [file1]: 'modified1 in parent', [file2]: 'modified2 in parent' },
            },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                isCurrentWorkingCopy: true,
            },
        ]);

        // Squash ONLY file1 to child
        await jjService.squashRevision({ paths: [filePath1], revision: '@-', intoRevision: '@' });

        // File 1 should be squashed (back to base in parent, modified in child)
        expect(repo.getFileContent('@-', file1).trim()).toBe('base1');
        expect(repo.getFileContent('@', file1)).toBe('modified1 in parent');

        // File 2 should NOT be squashed (still modified in parent)
        expect(repo.getFileContent('@-', file2)).toBe('modified2 in parent');
        // Child inherits File 2 from parent
        expect(repo.getFileContent('@', file2)).toBe('modified2 in parent');
    }, 30000);

    test('getLog without revisions returns multiple entries', async () => {
        repo.describe('c1');
        repo.new([], 'c2');
        repo.new([], 'c3');

        const logs = await jjService.getLog();
        expect(logs.length).toBeGreaterThanOrEqual(3);
    });

    test('getLog parses extended fields', async () => {
        repo.describe('test fields');
        const [log] = await jjService.getLog({ revision: '@' });

        expect(log.change_id_shortest).toBeDefined();
        expect(log.is_immutable).toBeDefined();
        expect(log.is_empty).toBeDefined();

        expect(log.is_immutable).toBe(false);
        expect(log.is_empty).toBe(true);

        const shortestId = log.change_id_shortest;
        if (!shortestId) {
            throw new Error('change_id_shortest not found');
        }
        expect(log.change_id.startsWith(shortestId)).toBe(true);
        expect(log.change_id_shortest?.length).toBeGreaterThan(0);
        expect(log.change_id_shortest?.length).toBeLessThan(log.change_id.length);
    });

    test('getLog populates nearest_visible_ancestors with gaps', async () => {
        // Setup: A -> B -> C -> D
        const ids = await buildGraph(repo, [
            { label: 'A', description: 'commit A' },
            { label: 'B', parents: ['A'], description: 'commit B' },
            { label: 'C', parents: ['B'], description: 'commit C' },
            { label: 'D', parents: ['C'], description: 'commit D' },
        ]);

        const idA = ids.A.changeId;
        const idD = ids.D.changeId;

        // Fetch only A and D. B and C are "missing".
        // Nearest visible ancestor of D in (A|D) should be A.
        const logs = await jjService.getLog({
            revision: `(${idA} | ${idD})`,
            includeNearestVisibleAncestors: true,
        });

        const logD = logs.find((l) => l.change_id === idD);
        const logA = logs.find((l) => l.change_id === idA);

        expect(logD).toBeDefined();
        expect(logA).toBeDefined();

        // Immediate parent of D is C
        expect(logD?.parents[0].commit_id).toBe(ids.C.commitId);
        expect(logD?.parents[0].change_id).toBe(ids.C.changeId);

        // Nearest visible ancestor of D in (A|D) is A
        expect(logD?.nearest_visible_ancestors).toContain(idA);
        expect(logD?.nearest_visible_ancestors?.length).toBe(1);

        // A's nearest visible ancestors should be empty (no ancestors in (A|D))
        expect(logA?.nearest_visible_ancestors?.length).toBe(0);
        expect(logA?.has_unresolved_parents).toBe(true);
    });

    test('getLog resolves discontinuous branches, merges, diamonds, limit truncation, divergence, and cache isolation (#666)', async () => {
        // Build:
        //   base
        //   ├─ p1 -> b1
        //   ├─ p2 -> b2
        //   └─ (merge m = p1 + p2)
        const ids = await buildGraph(repo, [
            { label: 'base', description: 'base' },
            { label: 'p1', parents: ['base'], description: 'p1' },
            { label: 'b1', parents: ['p1'], description: 'b1' },
            { label: 'p2', parents: ['base'], description: 'p2' },
            { label: 'b2', parents: ['p2'], description: 'b2' },
            { label: 'm', parents: ['p1', 'p2'], description: 'merge' },
        ]);

        // 1. Discontinuous branches (b2|p2|b1|p1, base omitted)
        const discontinuous = await jjService.getLog({
            revision: `commit_id("${ids.b2.commitId}") | commit_id("${ids.p2.commitId}") | commit_id("${ids.b1.commitId}") | commit_id("${ids.p1.commitId}")`,
            includeNearestVisibleAncestors: true,
        });
        const p2Log = discontinuous.find((l) => l.commit_id === ids.p2.commitId);
        const p1Log = discontinuous.find((l) => l.commit_id === ids.p1.commitId);
        const b2Log = discontinuous.find((l) => l.commit_id === ids.b2.commitId);
        expect(p2Log?.nearest_visible_ancestors).toEqual([]);
        expect(p2Log?.has_unresolved_parents).toBe(true);
        expect(p1Log?.nearest_visible_ancestors).toEqual([]);
        expect(p1Log?.has_unresolved_parents).toBe(true);
        expect(b2Log?.nearest_visible_ancestors).toEqual([ids.p2.changeId]);
        expect(b2Log?.has_unresolved_parents).toBe(false);

        // 2. Merge commit with 1 visible parent (p1) + 1 unresolved parent (p2 & base omitted)
        const partialMerge = await jjService.getLog({
            revision: `commit_id("${ids.m.commitId}") | commit_id("${ids.p1.commitId}")`,
            includeNearestVisibleAncestors: true,
        });
        const mPartial = partialMerge.find((l) => l.commit_id === ids.m.commitId);
        expect(mPartial?.nearest_visible_ancestors).toEqual([ids.p1.changeId]);
        expect(mPartial?.has_unresolved_parents).toBe(true);

        // 3. Merge with 1 bridge ancestor (bridgeParent hidden, base visible) + 1 unresolved parent (extMissing on separate root branch)
        const extra = await buildGraph(repo, [
            { label: 'extRoot', parents: ['root()'], description: 'ext root' },
            { label: 'extMissing', parents: ['extRoot'], description: 'ext missing' },
            { label: 'bridgeParent', parents: [ids.base.commitId], description: 'bridge parent' },
            { label: 'mixMerge', parents: ['bridgeParent', 'extMissing'], description: 'mix merge' },
        ]);
        const mixLogs = await jjService.getLog({
            revision: `commit_id("${extra.mixMerge.commitId}") | commit_id("${ids.base.commitId}")`,
            includeNearestVisibleAncestors: true,
        });
        const mixEntry = mixLogs.find((l) => l.commit_id === extra.mixMerge.commitId);
        expect(mixEntry?.nearest_visible_ancestors).toEqual([ids.base.changeId]);
        expect(mixEntry?.has_unresolved_parents).toBe(true);

        // 4. Merge with 2 unresolved parents (both missing and no visible ancestors)
        const unresolvedMerge = await jjService.getLog({
            revision: `commit_id("${ids.m.commitId}")`,
            includeNearestVisibleAncestors: true,
        });
        expect(unresolvedMerge[0].nearest_visible_ancestors).toEqual([]);
        expect(unresolvedMerge[0].has_unresolved_parents).toBe(true);

        // 5. root() has zero parents -> nearest_visible_ancestors: [], has_unresolved_parents: false
        const rootLogs = await jjService.getLog({ revision: 'root()', includeNearestVisibleAncestors: true });
        expect(rootLogs[0].parents).toEqual([]);
        expect(rootLogs[0].nearest_visible_ancestors).toEqual([]);
        expect(rootLogs[0].has_unresolved_parents).toBe(false);

        // 6. Diamond merge: p1 visible, p2 hidden, base visible (already reachable via p1)
        const diamond = await jjService.getLog({
            revision: `commit_id("${ids.m.commitId}") | commit_id("${ids.p1.commitId}") | commit_id("${ids.base.commitId}")`,
            includeNearestVisibleAncestors: true,
        });
        const mDiamond = diamond.find((l) => l.commit_id === ids.m.commitId);
        expect(mDiamond?.nearest_visible_ancestors).toEqual([ids.p1.changeId]);
        expect(mDiamond?.has_unresolved_parents).toBe(false);

        // 7. -n limit truncation filters out ancestors excluded by the limit
        const limited = await jjService.getLog({
            revision: `commit_id("${ids.b1.commitId}") | commit_id("${ids.p1.commitId}") | commit_id("${ids.base.commitId}")`,
            limit: 1,
            includeNearestVisibleAncestors: true,
        });
        expect(limited).toHaveLength(1);
        expect(limited[0].nearest_visible_ancestors).toEqual([]);
        expect(limited[0].has_unresolved_parents).toBe(true);

        // 8. Cache hygiene: query by raw commit_id (verified cache hit) must not leak graph-only fields
        await jjService.getLog({
            revision: `commit_id("${ids.p2.commitId}")`,
            includeNearestVisibleAncestors: true,
        });
        expect(jjService.hasCachedLogEntry(ids.p2.commitId)).toBe(true);
        const cached = await jjService.getLog({
            revision: ids.p2.commitId,
            limit: 1,
            omitChanges: true,
        });
        expect(cached[0].nearest_visible_ancestors).toBeUndefined();
        expect(cached[0].has_unresolved_parents).toBeUndefined();

        // 9. Divergent commits: parent resolution uses exact commit_id without ambiguity errors
        const div = await buildGraph(repo, [
            { label: 'dBase', description: 'div base' },
            { label: 'd1', parents: ['dBase'], description: 'div 1' },
        ]);
        repo.describe('div-1', div.d1.changeId);
        const prevOpId = cp
            .execFileSync('jj', ['--no-pager', 'op', 'log', '--no-graph', '-n', '2', '-T', 'id ++ "\\n"'], {
                cwd: repo.path,
                encoding: 'utf8',
            })
            .trim()
            .split('\n')[1];
        cp.execFileSync('jj', ['--no-pager', '--at-op', prevOpId, 'describe', '-r', div.d1.changeId, '-m', 'div-a'], {
            cwd: repo.path,
        });
        const divergentCopies = await jjService.getLog({
            revision: `change_id("${div.d1.changeId}")`,
            includeNearestVisibleAncestors: true,
        });
        expect(divergentCopies).toHaveLength(2);
        expect(divergentCopies.every((e) => e.is_divergent)).toBe(true);
        // With dBase omitted from the log slice, each divergent copy resolves cleanly with has_unresolved_parents = true
        expect(divergentCopies.every((e) => e.nearest_visible_ancestors?.length === 0)).toBe(true);
        expect(divergentCopies.every((e) => e.has_unresolved_parents === true)).toBe(true);

        repo.new([divergentCopies[0].commit_id], 'child of divergent');
        const childOfDupCommitId = repo.getCommitId('@');
        const divLogs = await jjService.getLog({
            revision: `commit_id("${childOfDupCommitId}") | commit_id("${div.dBase.commitId}")`,
            includeNearestVisibleAncestors: true,
        });
        const childEntry = divLogs.find((l) => l.commit_id === childOfDupCommitId);
        expect(childEntry?.nearest_visible_ancestors).toEqual([div.dBase.changeId]);
        expect(childEntry?.has_unresolved_parents).toBe(false);
    });

    test('getLog does not populate nearest_visible_ancestors by default', async () => {
        repo.describe('test');
        const [log] = await jjService.getLog({ revision: '@' });
        expect(log.nearest_visible_ancestors).toBeUndefined();
    });

    test('getLog detects empty status correctly', async () => {
        const filePath = path.join(repo.path, 'not-empty.txt');
        fs.writeFileSync(filePath, 'content');

        repo.describe('not empty');
        const [log] = await jjService.getLog({ revision: '@' });
        expect(log.is_empty).toBe(false);

        repo.new(['@'], 'empty child');
        const [emptyLog] = await jjService.getLog({ revision: '@' });
        expect(emptyLog.is_empty).toBe(true);
    });

    test('getLog populates is_root accurately for root() and non-root revisions', async () => {
        const [rootLog] = await jjService.getLog({ revision: 'root()' });
        expect(rootLog.is_root).toBe(true);

        const [wcLog] = await jjService.getLog({ revision: '@' });
        expect(wcLog.is_root).toBe(false);
    });

    test('getLog parses parents_immutable correctly', async () => {
        repo.describe('child of root');
        const [child] = await jjService.getLog({ revision: '@' });

        expect(child.parents).toBeDefined();
        expect(child.parents.length).toBeGreaterThan(0);
        expect(child.parents[0].is_immutable).toBe(true);

        repo.new(['@'], 'grandchild');
        const [grandchild] = await jjService.getLog({ revision: '@' });

        expect(grandchild.parents).toBeDefined();
        expect(grandchild.parents[0].is_immutable).toBe(false);
    });

    test('getLog parses tags correctly', async () => {
        const ids = await buildGraph(repo, [
            {
                label: 'commit',
                description: 'tagged commit',
            },
            {
                label: 'child',
                parents: ['commit'],
                description: 'child commit',
                isCurrentWorkingCopy: true, // moves @ here
            },
        ]);

        const changeId = ids.commit.changeId;
        repo.tag('test-tag-1', changeId);
        repo.tag('test-tag-2', changeId);

        const [log] = await jjService.getLog({ revision: changeId });

        expect(log.tags).toBeDefined();
        expect(Array.isArray(log.tags)).toBe(true);
        expect(log.tags).toContain('test-tag-1');
        expect(log.tags).toContain('test-tag-2');
        expect(log.tags?.length).toBe(2);
    });

    test('getLog parses author and committer with full details', async () => {
        repo.describe('author test');
        const [log] = await jjService.getLog({ revision: '@' });

        // Verify author structure (values may come from global jj config, not repo-local)
        expect(typeof log.author).toBe('object');
        expect(typeof log.author.name).toBe('string');
        expect(log.author.name.length).toBeGreaterThan(0);
        expect(log.author.email).toContain('@');

        // Verify committer has correct values (from TestRepo repo-local config)
        expect(log.committer?.name).toBe('Test User');
        expect(log.committer?.email).toBe('test@example.com');

        // Verify timestamps are valid ISO 8601 format and parseable
        const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
        expect(log.author.timestamp).toMatch(isoPattern);
        expect(log.committer.timestamp).toMatch(isoPattern);

        // Verify timestamps are actual parseable dates
        const authorDate = new Date(log.author.timestamp);
        const committerDate = new Date(log.committer.timestamp);
        expect(authorDate.getTime()).not.toBeNaN();
        expect(committerDate.getTime()).not.toBeNaN();
    });

    test('duplicate command creates copy', async () => {
        repo.describe('original');
        const originalChangeId = repo.getChangeId('@');

        await jjService.duplicate(originalChangeId);

        const logs = repo.getLog('all()', 'change_id ++ " " ++ description').split('\n');
        const duplicates = logs.filter((l) => l.includes('original'));
        expect(duplicates.length).toBeGreaterThanOrEqual(2);
    });

    test('duplicate command with onto creates copy with target as parent', async () => {
        repo.describe('target-parent');
        const targetId = repo.getChangeId('@');
        repo.new(['root()']);
        repo.describe('to-duplicate');
        const sourceId = repo.getChangeId('@');

        await jjService.duplicate(sourceId, { onto: targetId });

        const logs = repo.getLog('all()', 'change_id ++ " " ++ description').split('\n');
        const duplicates = logs.filter((l) => l.includes('to-duplicate'));
        expect(duplicates.length).toBeGreaterThanOrEqual(2);

        // Find the duplicate changeId (not equal to sourceId)
        const duplicateEntry = duplicates.find((l) => !l.startsWith(sourceId));
        expect(duplicateEntry).toBeDefined();
        if (duplicateEntry) {
            const dupChangeId = duplicateEntry.split(' ')[0];
            const parents = repo.getParents(dupChangeId);
            expect(parents).toContain(targetId);
        }
    });

    test('abandon command removes revision', async () => {
        repo.describe('to-abandon');
        const changeId = repo.getChangeId('@');
        const desc = repo.getDescription('@');
        expect(desc.trim()).toBe('to-abandon');

        await jjService.abandon('@');

        const newChangeId = repo.getChangeId('@');
        expect(newChangeId).not.toBe(changeId);
        const log = repo.getLog('all()', 'change_id');
        expect(log).not.toContain(changeId);
    });

    test('Button Action Simulation (New, Squash, Duplicate, Abandon)', async () => {
        repo.describe('initial');
        const initialChangeId = repo.getChangeId('@');

        const childId = await jjService.new({ parents: [initialChangeId] });

        const childParents = repo.getParents(childId);
        expect(childParents[0]).toBe(initialChangeId);

        repo.writeFile('file.txt', 'child content');

        const grandchildId = await jjService.new({ parents: [childId] });
        const grandchildParents = repo.getParents(grandchildId);
        expect(grandchildParents[0]).toBe(childId);

        repo.writeFile('file.txt', 'grandchild content');

        const grandchildChangeId = repo.getChangeId(grandchildId);
        await jjService.squashRevision({ revision: grandchildChangeId });

        const content = repo.getFileContent('@', 'file.txt');
        expect(content).toBe('grandchild content');

        await jjService.duplicate('@');

        // Use all() and increase timeout wait if needed, though run() handles sync
        const logAfter = repo.getLog('all()', 'change_id');
        const linesAfter = logAfter.trim().split('\n');
        expect(linesAfter.length).toBeGreaterThanOrEqual(1); // At least child'

        await jjService.abandon('@');
    }, 30000);

    test('showDetails returns string signature', async () => {
        repo.describe('details test');
        const output = await jjService.showDetails('@');
        expect(output).toContain('details test');
        expect(typeof output).toBe('string');
    });

    test('getLog handles complex graph (forks)', async () => {
        await buildGraph(repo, [
            { label: 'root', description: 'root' },
            { label: 'parent', parents: ['root'], description: 'parent' },
            { label: 'child1', parents: ['parent'], description: 'child1' },
            { label: 'child2', parents: ['parent'], description: 'child2', isCurrentWorkingCopy: true },
        ]);

        const logs = await jjService.getLog();

        expect(logs.length).toBeGreaterThanOrEqual(4);

        const child1Log = logs.find((l) => l.description.trim() === 'child1');
        const child2Log = logs.find((l) => l.description.trim() === 'child2');
        const parentLog = logs.find((l) => l.description.trim() === 'parent');

        expect(child1Log).toBeDefined();
        expect(child2Log).toBeDefined();
        expect(parentLog).toBeDefined();

        expect(child1Log?.parents[0].commit_id).toBe(parentLog?.commit_id);
        expect(child2Log?.parents[0].commit_id).toBe(parentLog?.commit_id);
    }, 30000);

    test('Complex Replay (Reproduce User Scenario) with return IDs', async () => {
        const { Initial, FakeTS, CC, Cool, VPM, Orcs, HEAD } = await buildGraph(repo, [
            {
                label: 'Initial',
                description: 'initial commit',
            },
            {
                label: 'FakeTS',
                parents: ['Initial'],
                description: 'Added a fake ts file',
            },
            {
                label: 'CC',
                parents: ['FakeTS'],
                description: 'cc file and stuff',
            },
            {
                label: 'Cool',
                parents: ['Initial'],
                description: "It's pretty cool I guess",
            },
            {
                label: 'VPM',
                parents: ['Cool'],
                description: 'vpmososp',
            },
            {
                label: 'Orcs',
                parents: ['Cool'],
                description: 'Orcs are coming',
            },
            {
                label: 'HEAD',
                parents: ['VPM'],
                description: 'tqlynzyq',
                isCurrentWorkingCopy: true,
            },
        ]);

        const headId = HEAD.changeId;

        repo.edit(headId);
        const logs = await jjService.getLog();

        const getDesc = (id: string) => logs.find((l) => l.change_id === id)?.description.trim();
        const getParents = (id: string) => {
            const entry = logs.find((l) => l.change_id === id);
            if (!entry) {
                return [];
            }
            return entry.parents
                .map((p) => {
                    const parentLog = logs.find((l) => l.commit_id === p.commit_id);
                    return parentLog ? parentLog.change_id : undefined;
                })
                .filter(Boolean);
        };

        const initialId = Initial.changeId;
        const fakeTSId = FakeTS.changeId;
        const ccId = CC.changeId;
        const coolId = Cool.changeId;
        const vpmId = VPM.changeId;
        const orcsId = Orcs.changeId;
        const headChangeId = HEAD.changeId;

        expect(getDesc(initialId)).toContain('initial commit');
        expect(getDesc(fakeTSId)).toContain('Added a fake ts file');
        expect(getDesc(ccId)).toContain('cc file');
        expect(getDesc(coolId)).toContain('pretty cool');
        expect(getDesc(vpmId)).toContain('vpmososp');
        expect(getDesc(headChangeId)).toContain('tqlynzyq');
        expect(getDesc(orcsId)).toContain('Orcs');

        expect(getParents(fakeTSId)).toContain(initialId);
        expect(getParents(coolId)).toContain(initialId);
        expect(getParents(ccId)).toContain(fakeTSId);
        expect(getParents(vpmId)).toContain(coolId);
        expect(getParents(orcsId)).toContain(coolId);
        expect(getParents(headChangeId)).toContain(vpmId);
    }, 30000);

    test('describe with revision updates specific commit', async () => {
        const jj = new JjService(repo.path, NO_OP_LOGGER);
        repo.new([], 'parent');
        const parentId = repo.getChangeId('@');
        repo.new([], 'child');

        await jj.describe('updated parent', parentId);

        const parentLog = repo.getDescription(parentId);
        expect(parentLog.trim()).toBe('updated parent');
    });

    test('getDescription fetches full description', async () => {
        repo.describe('multiline\ndescription\ntest');
        const desc = await jjService.getDescription('@');
        expect(desc.trim()).toBe('multiline\ndescription\ntest');
    });

    test('getFileContent returns content at specific revision', async () => {
        repo.writeFile('content-test.txt', 'v1');
        repo.describe('v1');
        const v1ChangeId = repo.getChangeId('@');

        repo.new();
        repo.writeFile('content-test.txt', 'v2');

        const contentV1 = await jjService.getFileContent('content-test.txt', v1ChangeId);
        expect(contentV1).toBe('v1');

        const contentV2 = await jjService.getFileContent('content-test.txt', '@');
        expect(contentV2).toBe('v2');
    });

    test('setFileContent writes content to a specific revision', async () => {
        repo.writeFile('edit-me.txt', 'original content');
        repo.describe('parent');
        const parentId = repo.getChangeId('@');

        // Create a child commit on top
        repo.new();
        repo.writeFile('child-file.txt', 'child');

        // Edit the file in the parent revision
        await jjService.setFileContent(parentId, 'edit-me.txt', 'updated content');

        // Verify the parent revision has the new content
        const parentContent = repo.getFileContent(parentId, 'edit-me.txt');
        expect(parentContent).toBe('updated content');
    });

    test('setFilesContent writes multiple files to a specific revision atomically', async () => {
        const NUM_FILES = 5;
        const files = new Map<string, string>();
        for (let i = 1; i <= NUM_FILES; i++) {
            repo.writeFile(`file${i}.txt`, `old${i}`);
            files.set(`file${i}.txt`, `new${i}`);
        }
        repo.describe('parent');
        const parentId = repo.getChangeId('@');

        repo.new();
        repo.writeFile('child.txt', 'child');

        // Snapshot first to avoid snapshotting operations polluting the count
        repo.snapshot();
        const beforeOpId = repo.getCurrentOperationId();

        await jjService.setFilesContent(parentId, files);

        for (const [filePath, expectedContent] of files) {
            expect(repo.getFileContent(parentId, filePath)).toBe(expectedContent);
        }

        const ops = repo.getOperationsSince(beforeOpId);
        // Verify that the batch write is recorded as a single atomic operation in the op log
        const nonSnapshotOps = ops.filter((op) => !op.description.includes('snapshot'));
        expect(nonSnapshotOps.length).toBe(1);
    });

    test('squashPartialToParent handles new files (not in parent)', async () => {
        const fileName = 'new-file.txt';
        const filePath = path.join(repo.path, fileName);

        repo.new();

        const content = 'line1\nline2\n';
        repo.writeFile(fileName, content);

        const ranges = [{ startLine: 0, endLine: 1 }];

        await jjService.squashSelectionIntoParent(fileName, ranges);

        const parentContent = repo.getFileContent('@-', fileName);
        expect(parentContent).toBe(content);

        const diskContent = fs.readFileSync(filePath, 'utf8');
        expect(diskContent).toBe(content);

        const diff = await jjService.getDiff('@', fileName);
        expect(diff).toBe('');
    });

    test('squashSelectionIntoParent moves subset of changes', async () => {
        const fileName = 'partial.txt';

        repo.writeFile(fileName, 'line1\nline2\nline3\n');
        repo.describe('parent');
        repo.new();
        // Change line1 -> mod1
        // Change line3 -> mod3
        repo.writeFile(fileName, 'mod1\nline2\nmod3\n');

        // We want to move ONLY 'mod1' to parent.
        // Parent should become: 'mod1\nline2\nline3\n'
        // Child should become: 'mod1\nline2\nmod3\n'

        // Select 'mod1' (line 1, index 0)
        const ranges = [{ startLine: 0, endLine: 0 }];

        await jjService.squashSelectionIntoParent(fileName, ranges);

        // Verify Parent Content
        const parentContent = await jjService.getFileContent(fileName, '@-');
        expect(parentContent).toBe('mod1\nline2\nline3\n');

        // Verify Child Content (should remain same)
        const childContent = repo.readFile(fileName);
        expect(childContent).toBe('mod1\nline2\nmod3\n');
    });

    test('squashSelectionIntoParent moves deletion', async () => {
        const fileName = 'deletion.txt';

        // Parent
        repo.writeFile(fileName, 'keep\ndelete\n');
        repo.describe('parent');
        repo.new();

        // Child deletes 'delete'
        repo.writeFile(fileName, 'keep\n');

        // Select the deletion (approximate range covering the area)
        const ranges = [{ startLine: 1, endLine: 2 }];

        await jjService.squashSelectionIntoParent(fileName, ranges);

        // Parent should now have deleted the line
        const parentContent = await jjService.getFileContent(fileName, '@-');
        expect(parentContent).toBe('keep\n');
    });

    test('squashSelectionIntoParent moves selected lines and PRESERVES others in a stack', async () => {
        // Setup: Grandparent -> Parent -> Child
        const ids = await buildGraph(repo, [
            { label: 'grandparent', description: 'grandparent', files: { 'file.txt': 'line 0\n' } },
            {
                label: 'parent',
                parents: ['grandparent'],
                description: 'parent',
                files: { 'file.txt': 'line 0\nline 1\n' },
            },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: { 'file.txt': 'line 0\nline 1\nline 2\nline 3\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        const grandparentId = ids.grandparent.changeId;
        const parentId = ids.parent.changeId;
        const childId = ids.child.changeId;

        // Verify initial state
        const initialChildDiff = await jjService.getDiff(childId, 'file.txt');
        expect(initialChildDiff).toContain('+line 2');
        expect(initialChildDiff).toContain('+line 3');

        // Target: We want to move 'line 2' from Child to Parent, but keep 'line 3' in child.
        await jjService.squashSelectionIntoParent('file.txt', [{ startLine: 2, endLine: 2 }], childId);

        // After move:
        // Parent should have 'line 0\nline 1\nline 2\n'
        const parentContent = await jjService.getFileContent('file.txt', parentId);
        expect(parentContent).toBe('line 0\nline 1\nline 2\n');

        // Child should have 'line 0\nline 1\nline 2\nline 3\n'
        const childContent = await jjService.getFileContent('file.txt', childId);
        expect(childContent).toBe('line 0\nline 1\nline 2\nline 3\n');

        // Child's DIFF should only show '+line 3' (relative to new parent)
        const newChildDiff = await jjService.getDiff(childId, 'file.txt');
        expect(newChildDiff).not.toContain('+line 2');
        expect(newChildDiff).toContain('+line 3');

        // Grandparent should remain UNCHANGED
        const grandparentContent = await jjService.getFileContent('file.txt', grandparentId);
        expect(grandparentContent).toBe('line 0\n');
    });

    test('concurrent squashSelectionIntoParent calls serialize without losing hunks or diverging', async () => {
        const fileName = 'concurrent.txt';
        // Keep the three edited lines >= 7 lines apart so each edit sits outside -U3
        // unified-diff context of the others; this catches stale _diffContentCache reads.
        const parentLines = Array.from({ length: 17 }, (_, i) => `line${i + 1}`);
        const childLines = [...parentLines];
        childLines[1] = 'mod2';
        childLines[8] = 'mod9';
        childLines[15] = 'mod16';

        const expectedParentLines = [...parentLines];
        expectedParentLines[1] = 'mod2';
        expectedParentLines[8] = 'mod9';

        await buildGraph(repo, [
            {
                label: 'parent',
                description: 'parent',
                files: { [fileName]: `${parentLines.join('\n')}\n` },
            },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: { [fileName]: `${childLines.join('\n')}\n` },
                isCurrentWorkingCopy: true,
            },
        ]);

        await Promise.all([
            jjService.squashSelectionIntoParent(fileName, [{ startLine: 1, endLine: 1 }]),
            jjService.squashSelectionIntoParent(fileName, [{ startLine: 8, endLine: 8 }]),
        ]);

        const parentContent = await jjService.getFileContent(fileName, '@-');
        expect(parentContent).toBe(`${expectedParentLines.join('\n')}\n`);

        const childContent = repo.readFile(fileName);
        expect(childContent).toBe(`${childLines.join('\n')}\n`);

        const childDiff = await jjService.getDiff('@', fileName);
        expect(childDiff).not.toContain('+mod2');
        expect(childDiff).not.toContain('+mod9');
        expect(childDiff).toContain('+mod16');

        const entries = await jjService.getLog({ revision: '@ | @-', omitChanges: true });
        expect(entries).toHaveLength(2);
        expect(entries.every((e) => !e.is_divergent)).toBe(true);
    });

    test('getConflictedFiles returns conflicted paths', async () => {
        await buildGraph(repo, [
            { label: 'base', description: 'base', files: { 'conflict.txt': 'base\n' } },
            { label: 'left', parents: ['base'], description: 'left', files: { 'conflict.txt': 'left\n' } },
            { label: 'right', parents: ['base'], description: 'right', files: { 'conflict.txt': 'right\n' } },
            { label: 'merge', parents: ['left', 'right'], description: 'merge', isCurrentWorkingCopy: true },
        ]);

        const conflictedFiles = await jjService.getConflictedFiles();
        expect(conflictedFiles).toEqual(['conflict.txt']);
    });

    test('getConflictParts returns correct parts', async () => {
        const fileName = 'conflict.txt';
        await buildGraph(repo, [
            { label: 'base', description: 'base', files: { [fileName]: 'base content\n' } },
            { label: 'left', parents: ['base'], description: 'left', files: { [fileName]: 'left content\n' } },
            { label: 'right', parents: ['base'], description: 'right', files: { [fileName]: 'right content\n' } },
            { label: 'merge', parents: ['left', 'right'], description: 'merge', isCurrentWorkingCopy: true },
        ]);

        // Now we have a conflict in conflict.txt
        const parts = await jjService.getConflictParts(fileName);

        expect(parts.base).toBe('base content\n');
        expect(parts.left).toBe('left content\n');
        expect(parts.right).toBe('right content\n');
    });

    test('getConflictParts throws when file has no conflict or resolve fails', async () => {
        await expect(jjService.getConflictParts('nonexistent-conflict.txt')).rejects.toThrow();
    });

    test('getConflictParts handles conflict where base does not exist', async () => {
        const fileName = 'add-conflict.txt';
        await buildGraph(repo, [
            { label: 'root', description: 'root' },
            { label: 'left', parents: ['root'], description: 'left', files: { [fileName]: 'left only\n' } },
            { label: 'right', parents: ['root'], description: 'right', files: { [fileName]: 'right only\n' } },
            { label: 'merge', parents: ['left', 'right'], description: 'merge', isCurrentWorkingCopy: true },
        ]);

        const parts = await jjService.getConflictParts(fileName);
        expect(parts.base).toBe('');
        expect(parts.left).toBe('left only\n');
        expect(parts.right).toBe('right only\n');
    });

    test('getConflictParts handles modify/delete conflict where right side is deleted', async () => {
        const fileName = 'mod-del-conflict.txt';
        const ids = await buildGraph(repo, [
            { label: 'root', description: 'root', files: { [fileName]: 'base content\n' } },
            { label: 'left', parents: ['root'], description: 'left', files: { [fileName]: 'modified content\n' } },
        ]);
        repo.new([ids.root.changeId], 'right');
        repo.deleteFile(fileName);
        const rightChangeId = repo.getChangeId('@');
        repo.new([ids.left.changeId, rightChangeId], 'merge');

        const parts = await jjService.getConflictParts(fileName);
        expect(parts.base).toBe('base content\n');
        expect(parts.left).toBe('modified content\n');
        expect(parts.right).toBe('');
    });

    test('getConflictParts handles delete/modify conflict where left side is deleted', async () => {
        const fileName = 'del-mod-conflict.txt';
        const ids = await buildGraph(repo, [
            { label: 'root', description: 'root', files: { [fileName]: 'base content\n' } },
            { label: 'right', parents: ['root'], description: 'right', files: { [fileName]: 'modified content\n' } },
        ]);
        repo.new([ids.root.changeId], 'left');
        repo.deleteFile(fileName);
        const leftChangeId = repo.getChangeId('@');
        repo.new([leftChangeId, ids.right.changeId], 'merge');

        const parts = await jjService.getConflictParts(fileName);
        expect(parts.base).toBe('base content\n');
        expect(parts.left).toBe('');
        expect(parts.right).toBe('modified content\n');
    });

    test('getLog returns file changes with statuses', async () => {
        await buildGraph(repo, [
            {
                label: 'setup',
                description: 'setup',
                files: { 'modified.txt': 'initial', 'deleted.txt': 'to delete' },
            },
            { parents: ['setup'], isCurrentWorkingCopy: true },
        ]);

        // Operations
        repo.writeFile('added.txt', 'new'); // Added
        repo.writeFile('modified.txt', 'modified'); // Modified
        repo.deleteFile('deleted.txt'); // Deleted

        const [log] = await jjService.getLog({ revision: '@' });
        const changes = log.changes;
        if (!changes) {
            throw new Error('changes not found');
        }

        const added = changes.find((c) => c.path === 'added.txt');
        const modified = changes.find((c) => c.path === 'modified.txt');
        const deleted = changes.find((c) => c.path === 'deleted.txt');

        expect(added).toBeDefined();
        expect(added?.status).toBe('added');

        expect(modified).toBeDefined();
        expect(modified?.status).toBe('modified');

        expect(deleted).toBeDefined();
        expect(deleted?.status).toBe('deleted');
    });

    test('moveBookmark moves bookmark to revision', async () => {
        // Setup: Create a bookmark on initial commit
        repo.bookmark('test-bookmark', '@');

        // Create a new commit (child)
        await jjService.new({ message: 'child' });
        const [child] = await jjService.getLog({ revision: '@' });

        // Move bookmark to child
        await jjService.moveBookmark('test-bookmark', child.change_id);

        // Verify bookmark moved
        const [childLog] = await jjService.getLog({ revision: '@' });
        expect(childLog.bookmarks).toEqual(
            expect.arrayContaining([expect.objectContaining({ name: 'test-bookmark' })]),
        );
    });

    test('advanceBookmark advances all bookmarks to target revision', async () => {
        const ids = await buildGraph(repo, [
            { label: 'initial', description: 'initial' },
            { label: 'child1', parents: ['initial'], description: 'child1' },
            { label: 'child2', parents: ['child1'], description: 'child2' },
        ]);

        repo.bookmark('bookmark-a', ids.initial.changeId);
        repo.bookmark('bookmark-b', ids.initial.changeId);

        // Advance all bookmarks to child2
        await jjService.advanceBookmark(ids.child2.changeId);

        const [child2Log] = await jjService.getLog({ revision: ids.child2.changeId });
        expect(child2Log.bookmarks).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ name: 'bookmark-a' }),
                expect.objectContaining({ name: 'bookmark-b' }),
            ]),
        );
    });

    test('advanceBookmark advances only specified bookmarks to target revision', async () => {
        const ids = await buildGraph(repo, [
            { label: 'initial', description: 'initial' },
            { label: 'child1', parents: ['initial'], description: 'child1' },
            { label: 'child2', parents: ['child1'], description: 'child2' },
        ]);

        repo.bookmark('bookmark-a', ids.initial.changeId);
        repo.bookmark('bookmark-b', ids.initial.changeId);

        // Advance only bookmark-a to child2
        await jjService.advanceBookmark(ids.child2.changeId, ['bookmark-a']);

        // Verify bookmark-a moved to child2
        const [child2Log] = await jjService.getLog({ revision: ids.child2.changeId });
        expect(child2Log.bookmarks).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'bookmark-a' })]));
        expect(child2Log.bookmarks).not.toEqual(
            expect.arrayContaining([expect.objectContaining({ name: 'bookmark-b' })]),
        );

        // Verify bookmark-b remained on initial
        const [initialLog] = await jjService.getLog({ revision: ids.initial.changeId });
        expect(initialLog.bookmarks).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'bookmark-b' })]));
    });

    test('rebase command supports source and revision modes with children', async () => {
        // Setup: Root -> Target
        //       -> Grandparent -> Parent -> Child
        const ids = await buildGraph(repo, [
            { label: 'root', description: 'root' },
            { label: 'target', parents: ['root'], description: 'target' },
            { label: 'grandparent', parents: ['root'], description: 'grandparent' },
            { label: 'parent', parents: ['grandparent'], description: 'parent' },
            { label: 'child', parents: ['parent'], description: 'child', isCurrentWorkingCopy: true },
        ]);
        const rootId = ids.root.changeId;
        const targetId = ids.target.changeId;
        const grantparentId = ids.grandparent.changeId;
        const parentId = ids.parent.changeId;
        const childId = ids.child.changeId;

        // 1. Rebase -r check (Revision Mode)
        // Scenario: Move "Parent" (-r) to "Target". Child should stay on Grandparent.

        await jjService.rebase(parentId, { target: targetId, mode: 'revision' });

        const [parentLog] = await jjService.getLog({ revision: parentId });
        const [targetLog] = await jjService.getLog({ revision: targetId });
        const [childLog] = await jjService.getLog({ revision: childId });
        const [grandparentLog] = await jjService.getLog({ revision: grantparentId });

        // Parent is child of Target
        expect(parentLog.parents[0].commit_id).toBe(targetLog.commit_id);

        // Child is NOW child of Grandparent (orphaned from moved Parent)
        expect(childLog.parents[0].commit_id).toBe(grandparentLog.commit_id);

        // 2. Rebase -s check (Source Mode)
        // Scenario: Move Grandparent (-s) to Root. Child should follow.

        await jjService.rebase(grantparentId, { target: rootId, mode: 'source' });

        const [grandparentLogAfter] = await jjService.getLog({ revision: grantparentId });
        const [childLogAfter] = await jjService.getLog({ revision: childId });
        const [rootLog] = await jjService.getLog({ revision: rootId });

        // Grandparent is child of Root
        expect(grandparentLogAfter.parents[0].commit_id).toBe(rootLog.commit_id);

        // Child is child of Grandparent
        expect(childLogAfter.parents[0].commit_id).toBe(grandparentLogAfter.commit_id);
    });

    test('rebase command supports insertAfter and insertBefore in revision and branch modes', async () => {
        // Setup: Root -> A -> B -> C -> D
        const ids = await buildGraph(repo, [
            { label: 'root', description: 'root' },
            { label: 'a', parents: ['root'], description: 'commit A' },
            { label: 'b', parents: ['a'], description: 'commit B' },
            { label: 'c', parents: ['b'], description: 'commit C' },
            { label: 'd', parents: ['c'], description: 'commit D' },
        ]);

        // Scenario 1: Rebase revision C insertAfter A -> DAG becomes root -> A -> C -> B -> D
        await jjService.rebase(ids.c.changeId, { target: ids.a.changeId, placement: 'after', mode: 'revision' });

        const [cLog] = await jjService.getLog({ revision: ids.c.changeId });
        const [bLog] = await jjService.getLog({ revision: ids.b.changeId });
        const [dLog] = await jjService.getLog({ revision: ids.d.changeId });
        const [aLog] = await jjService.getLog({ revision: ids.a.changeId });

        expect(cLog.parents).toHaveLength(1);
        expect(cLog.parents[0].commit_id).toBe(aLog.commit_id);
        expect(bLog.parents).toHaveLength(1);
        expect(bLog.parents[0].commit_id).toBe(cLog.commit_id);
        expect(dLog.parents).toHaveLength(1);
        expect(dLog.parents[0].commit_id).toBe(bLog.commit_id);

        // Scenario 2: Rebase revision C insertBefore D -> DAG becomes root -> A -> B -> C -> D
        await jjService.rebase(ids.c.changeId, { target: ids.d.changeId, placement: 'before', mode: 'revision' });

        const [cLog2] = await jjService.getLog({ revision: ids.c.changeId });
        const [bLog2] = await jjService.getLog({ revision: ids.b.changeId });
        const [dLog2] = await jjService.getLog({ revision: ids.d.changeId });

        expect(bLog2.parents).toHaveLength(1);
        expect(bLog2.parents[0].commit_id).toBe(aLog.commit_id);
        expect(cLog2.parents).toHaveLength(1);
        expect(cLog2.parents[0].commit_id).toBe(bLog2.commit_id);
        expect(dLog2.parents).toHaveLength(1);
        expect(dLog2.parents[0].commit_id).toBe(cLog2.commit_id);

        // Scenario 3: Branch mode (mode: 'source') with insertAfter and insertBefore
        // Setup separate branch: Root -> BranchHead -> BranchChild
        const branchIds = await buildGraph(repo, [
            { label: 'root', description: 'root' },
            { label: 'branch_head', parents: ['root'], description: 'Branch Head' },
            { label: 'branch_child', parents: ['branch_head'], description: 'Branch Child' },
        ]);

        // Insert branch (branch_head + branch_child) after A in root -> A -> B -> C -> D
        await jjService.rebase(branchIds.branch_head.changeId, {
            target: ids.a.changeId,
            placement: 'after',
            mode: 'source',
        });

        const [rebasedBranchHead] = await jjService.getLog({ revision: branchIds.branch_head.changeId });
        const [rebasedBranchChild] = await jjService.getLog({ revision: branchIds.branch_child.changeId });

        expect(rebasedBranchHead.parents).toHaveLength(1);
        expect(rebasedBranchHead.parents[0].commit_id).toBe(aLog.commit_id);
        expect(rebasedBranchChild.parents).toHaveLength(1);
        expect(rebasedBranchChild.parents[0].commit_id).toBe(rebasedBranchHead.commit_id);

        // Setup another branch for insertBefore: Root -> BranchHead2 -> BranchChild2
        const branchIds2 = await buildGraph(repo, [
            { label: 'root', description: 'root' },
            { label: 'branch_head_2', parents: ['root'], description: 'Branch Head 2' },
            { label: 'branch_child_2', parents: ['branch_head_2'], description: 'Branch Child 2' },
        ]);

        // Insert branch (branch_head_2 + branch_child_2) before D
        await jjService.rebase(branchIds2.branch_head_2.changeId, {
            target: ids.d.changeId,
            placement: 'before',
            mode: 'source',
        });

        const [rebasedHead2] = await jjService.getLog({ revision: branchIds2.branch_head_2.changeId });
        const [rebasedChild2] = await jjService.getLog({ revision: branchIds2.branch_child_2.changeId });
        const [targetDLog] = await jjService.getLog({ revision: ids.d.changeId });

        expect(rebasedHead2.parents).toHaveLength(1);
        expect(rebasedChild2.parents).toHaveLength(1);
        expect(rebasedChild2.parents[0].commit_id).toBe(rebasedHead2.commit_id);
        expect(targetDLog.parents).toHaveLength(1);
        expect(targetDLog.parents[0].commit_id).toBe(rebasedChild2.commit_id);
    });

    test('rebase rejects empty target, empty source, and self-rebase', async () => {
        const ids = await buildGraph(repo, [
            { label: 'root', description: 'root' },
            { label: 'a', parents: ['root'], description: 'commit A' },
            { label: 'b', parents: ['a'], description: 'commit B' },
        ]);

        await expect(jjService.rebase('', { target: ids.a.changeId })).rejects.toThrow(
            'Rebase source must not be empty',
        );
        await expect(jjService.rebase('   ', { target: ids.a.changeId })).rejects.toThrow(
            'Rebase source must not be empty',
        );
        await expect(jjService.rebase(ids.a.changeId, { target: '' })).rejects.toThrow(
            'Rebase target must not be empty',
        );
        await expect(jjService.rebase(ids.a.changeId, { target: [] })).rejects.toThrow(
            'Rebase target must not be empty',
        );
        await expect(jjService.rebase(ids.a.changeId, { target: ['  '] })).rejects.toThrow(
            'Rebase target must not be empty',
        );
        await expect(jjService.rebase(ids.a.changeId, { target: ids.a.changeId })).rejects.toThrow(
            'Cannot rebase a revision onto or around itself',
        );
        await expect(jjService.rebase(`  ${ids.a.changeId}  `, { target: ids.a.changeId })).rejects.toThrow(
            'Cannot rebase a revision onto or around itself',
        );

        // Deduplicates identical targets gracefully
        await expect(
            jjService.rebase(ids.b.changeId, { target: [ids.a.changeId, `  ${ids.a.changeId}  `], mode: 'revision' }),
        ).resolves.toBeDefined();
    });

    test('getWorkingCopyChanges detects renamed file', async () => {
        const oldFile = 'old-rename.txt';
        const newFile = 'new-rename.txt';
        const content = 'line1\nline2\nline3\nline4\nline5\n'.repeat(10); // Sufficient content for similarity

        // Create file in parent
        repo.writeFile(oldFile, content);
        repo.describe('parent');

        // Start new change
        await jjService.new();

        repo.moveFile(oldFile, newFile);

        const changes = await jjService.getWorkingCopyChanges();

        // We expect jj to detect this as a rename because content is identical and large enough
        expect(changes.length).toBe(1);
        expect(changes[0].status).toBe('renamed');
        expect(changes[0].path).toBe(newFile);
        expect(changes[0].oldPath).toBe(oldFile);
    });

    test('getWorkingCopyChanges detects renamed file', async () => {
        const oldFile = 'old-rename.txt';
        const newFile = 'new-rename.txt';
        const content = 'line1\nline2\nline3\nline4\nline5\n'.repeat(10); // Sufficient content for similarity

        // Create file in parent
        repo.writeFile(oldFile, content);
        repo.describe('parent');

        await jjService.new();

        // Move file
        repo.moveFile(oldFile, newFile);

        const changes = await jjService.getWorkingCopyChanges();

        // We expect jj to detect this as a rename because content is identical and large enough
        expect(changes.length).toBe(1);
        expect(changes[0].status).toBe('renamed');
        expect(changes[0].path).toBe(newFile);
        expect(changes[0].oldPath).toBe(oldFile);
    });

    test('getLog includes oldPath for renamed files', async () => {
        const oldFile = 'old-log-rename.txt';
        const newFile = 'new-log-rename.txt';
        repo.writeFile(oldFile, 'log rename content');
        repo.describe('parent');
        await jjService.new();
        repo.moveFile(oldFile, newFile);

        const [logEntry] = await jjService.getLog({ revision: '@' });
        expect(logEntry).toBeDefined();

        const changes = logEntry.changes || [];
        const renameEntry = changes.find((c) => c.path === newFile);
        expect(renameEntry).toBeDefined();
        expect(renameEntry?.status).toBe('renamed');
        expect(renameEntry?.oldPath).toBe(oldFile);
    });

    test('commit runs jj commit', async () => {
        // Setup state: Make a change
        repo.writeFile('file.txt', 'content');

        await jjService.commit('my commit message');

        // Verification:
        // 1. Current working copy (@) should be empty/new
        // 2. Parent (@-) should have the message "my commit message"

        const [head] = await jjService.getLog({ revision: '@' });
        const [parent] = await jjService.getLog({ revision: '@-' });

        expect(head.description).toBe('');
        expect(parent.description.trim()).toBe('my commit message');
    });

    test('getLog handles atypical workspace names', async () => {
        const alphaRepo = repo.workspaceAdd('alpha:1.0', undefined, path.join(repo.path, 'alpha_1.0'));
        alphaRepo.new();

        const logEntries = await jjService.getLog({ revision: alphaRepo.getWorkingCopyId() });

        expect(logEntries.length).toBeGreaterThan(0);
        const head = logEntries[0];
        expect(head.working_copies).toContain('alpha:1.0');
    });

    test('getBookmarks returns JjBookmark objects including remote bookmarks', async () => {
        repo.describe('root commit');
        const ids = await buildGraph(repo, [
            { label: 'commitA', description: 'test bookmark push', bookmarks: ['feature-a', 'feature-b'] },
            {
                label: 'commitB',
                parents: ['commitA'],
                description: 'test local bookmark move',
                isCurrentWorkingCopy: true,
            },
        ]);

        // Setup a remote repo and push a bookmark to it to simulate a remote bookmark
        using remoteRepo = new ScopedTestRepo();
        remoteRepo.init();

        repo.addRemote('origin', remoteRepo.path);
        repo.config('remotes.origin.auto-track-bookmarks', '"*"');

        // Push feature-a to remote
        repo.gitPush('feature-a');

        // Move feature-a locally so it points to a different commit than the remote
        repo.bookmarkMove('feature-a', ids.commitB.changeId);

        // After move, feature-a@origin points to the parent, while local feature-a points to the child.
        // Since their targets differ, feature-a@origin will be returned by getBookmarks().
        const bookmarks = await jjService.getBookmarks();

        expect(bookmarks).toEqual([
            { name: 'feature-a', remote: null },
            { name: 'feature-a', remote: 'origin' },
            { name: 'feature-b', remote: null },
        ]);
    });

    test('getBookmarks with revision filters bookmarks by revision', async () => {
        using remoteRepo = new ScopedTestRepo();
        remoteRepo.init();

        repo.addRemote('origin', remoteRepo.path);
        repo.config('remotes.origin.auto-track-bookmarks', '"*"');

        repo.describe('root commit');
        const ids = await buildGraph(repo, [
            { label: 'commitA', description: 'commit A', bookmarks: ['feature-b'] },
            { label: 'commitB', parents: ['commitA'], description: 'commit B', bookmarks: ['feature-c'] },
            { label: 'commitC', parents: ['commitB'], description: 'commit C', bookmarks: ['feature-a'] },
            { label: 'commitD', parents: ['commitC'], description: 'commit D', isCurrentWorkingCopy: true },
        ]);

        // Push feature-b (which is at commitA) to remote
        repo.gitPush('feature-b');

        // Move feature-b locally to commit B
        repo.bookmarkMove('feature-b', ids.commitB.changeId);

        // Push feature-a (which is at commitC) to remote
        repo.gitPush('feature-a');

        // Move feature-a locally to commit D
        repo.bookmarkMove('feature-a', ids.commitD.changeId);

        // Query bookmarks on Commit B (@--)
        const parentBookmarks = await jjService.getBookmarks({ revision: '@--' });
        expect(parentBookmarks).toEqual([
            { name: 'feature-b', remote: null },
            { name: 'feature-b', remote: 'origin' },
            { name: 'feature-c', remote: null },
            { name: 'feature-c', remote: 'origin' },
        ]);

        // Query bookmarks on Commit D (@)
        const childBookmarks = await jjService.getBookmarks({ revision: '@' });
        expect(childBookmarks).toEqual([
            { name: 'feature-a', remote: null },
            { name: 'feature-a', remote: 'origin' },
        ]);
    });

    describe('checkTrackedPaths', () => {
        test('returns empty array when given empty paths', async () => {
            const paths = await jjService.checkTrackedPaths([]);
            expect(paths).toEqual([]);
        });

        test('returns only tracked paths', async () => {
            // Setup: 1 tracked file, 1 untracked file
            repo.writeFile('tracked.txt', 'tracked content');
            repo.describe('commit tracked'); // Committing marks it as tracked

            // In jj, files are auto-tracked unless ignored. So to have an untracked file, we ignore it.
            repo.writeFile('.gitignore', 'untracked.txt\n');
            repo.writeFile('untracked.txt', 'untracked content');

            const paths = await jjService.checkTrackedPaths(['tracked.txt', 'untracked.txt']);
            expect(paths).toEqual(['tracked.txt']);
        });

        test('returns all passed paths if jj file list errors', async () => {
            // Pass a path that causes jj file list to error (outside repo)
            const inputPaths = ['../outside.txt'];
            const paths = await jjService.checkTrackedPaths(inputPaths);

            // Should return the exact input paths array
            expect(paths).toEqual(inputPaths);
        });
    });

    test('getGitBlobHashes returns correct blob hashes', async () => {
        const fileName = 'blob.txt';
        const fileContent = 'blob content';

        // Create a file and commit it
        repo.writeFile(fileName, fileContent);
        repo.describe('blob test');
        const commitId = repo.getCommitId('@');

        // Calculate expected Git hash
        // Git blob hash is SHA-1 of "blob <size>\0<content>"
        // For 'blob content', size is 12.
        // echo -n "blob content" | git hash-object --stdin
        // We can use the repo's git command to get the hash of the file content
        const expectedHash = cp
            .execFileSync('git', ['hash-object', path.join(repo.path, fileName)], { cwd: repo.path })
            .toString()
            .trim();

        const hashes = await jjService.getGitBlobHashes(commitId, [fileName]);

        expect(hashes.size).toBe(1);
        expect(hashes.get(fileName)).toBe(expectedHash);

        const cachedHashes = await jjService.getGitBlobHashes(commitId, [fileName]);
        expect(cachedHashes.size).toBe(1);
        expect(cachedHashes.get(fileName)).toBe(expectedHash);
    });

    test('getGitBlobHashes negative-caches missing paths and handles unicode filenames', async () => {
        const unicodeFile = 'café.txt';
        repo.writeFile(unicodeFile, 'unicode content');
        repo.describe('unicode test');
        const commitId = repo.getCommitId('@');

        const expectedHash = cp
            .execFileSync('git', ['hash-object', path.join(repo.path, unicodeFile)], { cwd: repo.path })
            .toString()
            .trim();

        const hashes = await jjService.getGitBlobHashes(commitId, [unicodeFile, 'non-existent.txt']);
        expect(hashes.size).toBe(1);
        expect(hashes.get(unicodeFile)).toBe(expectedHash);
        expect(hashes.has('non-existent.txt')).toBe(false);

        // Repeated query should use cache including negative cache for missing path
        const cachedHashes = await jjService.getGitBlobHashes(commitId, [unicodeFile, 'non-existent.txt']);
        expect(cachedHashes.size).toBe(1);
        expect(cachedHashes.get(unicodeFile)).toBe(expectedHash);
    });

    test('getLog detects divergent commits and offsets', async () => {
        // 1. Create a commit
        repo.describe('version 1');
        const commitIdV1 = repo.getCommitId('@');

        // 2. Edit the commit message (creates V2)
        repo.describe('version 2');
        const commitIdV2 = repo.getCommitId('@');

        // 3. Bookmark the old commit ID to make it visible
        repo.bookmark('old-version', commitIdV1);

        // Now we have two visible commits for the same change ID: commitIdV1 and commitIdV2
        const logs = await jjService.getLog({ revision: 'all()' });

        const v1Entry = logs.find((l) => l.commit_id === commitIdV1);
        const v2Entry = logs.find((l) => l.commit_id === commitIdV2);

        expect(v1Entry).toBeDefined();
        expect(v2Entry).toBeDefined();

        expect(v1Entry?.is_divergent).toBe(true);
        expect(v2Entry?.is_divergent).toBe(true);

        // Verification of combined change_id
        expect(v1Entry?.change_id).toMatch(/\/\d+$/);
        expect(v2Entry?.change_id).toMatch(/\/\d+$/);

        // In this test setup, V1 gets offset 1 and V2 gets offset 0
        expect(v1Entry?.change_id_offset).toBe(1);
        expect(v2Entry?.change_id_offset).toBe(0);
        expect(v1Entry?.change_id_offset).not.toBe(v2Entry?.change_id_offset);
    });

    test('getLog() includes workspace labels in working_copies field', async () => {
        const workspaceName = 'repo2';

        // Create commits first
        const otherCommit = await buildGraph(repo, [{ label: 'other', description: 'other' }]);
        const otherCommitId = otherCommit.other.changeId;

        // Current workspace 'default' is at 'other'
        const currentWcId = repo.getChangeId('@');

        repo.workspaceAdd(workspaceName, otherCommitId);

        const logs = await jjService.getLog({ revision: 'all()' });

        // The second workspace created a new commit on top of otherCommit
        // Find the commit that has the repo2 workspace label
        const repo2WcEntry = logs.find((l) => l.working_copies?.some((w) => w.startsWith(workspaceName)));

        expect(repo2WcEntry).toBeDefined();
        expect(repo2WcEntry?.is_current_working_copy).toBe(false);

        // Find the commit that is the current working copy
        const currentWcEntry = logs.find((l) => l.is_current_working_copy);
        expect(currentWcEntry).toBeDefined();
        expect(currentWcEntry?.change_id).toBe(currentWcId);
        expect(currentWcEntry?.working_copies).toContain('default');
    });

    describe('upload', () => {
        test('upload with revision includes -r flag', async () => {
            using remoteRepo = new ScopedTestRepo();
            remoteRepo.init();
            repo.addRemote('origin', remoteRepo.path);
            repo.config('remotes.origin.auto-track-bookmarks', '"*"');

            try {
                // In a test repo with origin remote, jj git push -r <bad-rev> should fail with a revision error
                await jjService.upload('non-existent-rev', 'git', 'push');
                expect.fail('Should have failed due to non-existent revision');
            } catch (e: unknown) {
                if (e instanceof Error) {
                    // This confirms the -r flag was passed because jj is complaining about the specific revision string
                    expect(e.message).toContain('non-existent-rev');
                } else {
                    throw e;
                }
            }
        });

        test('upload without revision omits -r flag', async () => {
            using remoteRepo = new ScopedTestRepo();
            remoteRepo.init();
            repo.addRemote('origin', remoteRepo.path);
            repo.config('remotes.origin.auto-track-bookmarks', '"*"');

            // In a test repo with origin remote, jj git push should succeed without a revision error
            await jjService.upload(undefined, 'git', 'push');
        });
    });

    describe('prev and next', () => {
        test('prev and next move working copy along linear history', async () => {
            const ids = await buildGraph(repo, [
                { label: 'c1', description: 'commit 1' },
                { label: 'c2', parents: ['c1'], description: 'commit 2' },
                { label: 'wc', parents: ['c2'], description: '', isCurrentWorkingCopy: true },
            ]);

            await jjService.prev();
            expect(repo.getParents('@')).toEqual([ids.c1.changeId]);

            await jjService.next();
            expect(repo.getParents('@')).toEqual([ids.c2.changeId]);
        });
    });

    describe('splitFiles', () => {
        test('formatRootFileFileset escapes backslashes, quotes, and control characters', () => {
            expect(formatRootFileFileset('a:b.txt')).toBe('root-file:"a:b.txt"');
            expect(formatRootFileFileset('-flag.txt')).toBe('root-file:"-flag.txt"');
            expect(formatRootFileFileset('dir/q"u\\o\t\x1b.txt')).toBe('root-file:"dir/q\\"u\\\\o\\t\\x1b.txt"');
        });

        test('returns early when paths is empty', async () => {
            const beforeLog = repo.getLog('all()', 'change_id');
            await jjService.splitFiles({ revision: '@', paths: [], placement: 'before' });
            expect(repo.getLog('all()', 'change_id')).toBe(beforeLog);
        });

        test('splits files before and after target revision including special-character filenames', async () => {
            const ids = await buildGraph(repo, [
                { label: 'base', description: 'base', files: { 'base.txt': 'base\n' } },
                {
                    label: 'target',
                    parents: ['base'],
                    description: 'target desc',
                    files: {
                        '-dash[1] file.txt': 'special content\n',
                        'sub dir/file two.txt': 'two content\n',
                        'remain.txt': 'remain content\n',
                    },
                    isCurrentWorkingCopy: true,
                },
            ]);

            await jjService.splitFiles({
                revision: ids.target.changeId,
                paths: ['-dash[1] file.txt'],
                placement: 'before',
                message: 'split before msg',
            });

            const [beforeId] = repo.getParents(ids.target.changeId);
            expect(repo.getDescription(beforeId)).toBe('split before msg');
            expect((await jjService.getChanges(beforeId)).map((c) => c.path)).toEqual(['-dash[1] file.txt']);

            await jjService.splitFiles({
                revision: ids.target.changeId,
                paths: [path.join(repo.path, 'sub dir/file two.txt')],
                placement: 'after',
            });

            const [afterId] = repo.getChildren(ids.target.changeId);
            expect(repo.getDescription(afterId)).toBe('');
            expect((await jjService.getChanges(afterId)).map((c) => c.path)).toEqual(['sub dir/file two.txt']);
            expect((await jjService.getChanges(ids.target.changeId)).map((c) => c.path)).toEqual(['remain.txt']);
            expect(repo.getDescription(ids.target.changeId)).toBe('target desc');
        });
    });
});

interface JjServicePathHelpers {
    toRelative(filePath: string): Promise<string>;
    toRepoRelative(filePath: string): Promise<string>;
}

class WinDriveStubFs extends NodeHostFs {
    public readonly realpathCalls: string[] = [];
    private readonly normalizedMap: Map<string, string>;

    constructor(realpathMap: ReadonlyMap<string, string>) {
        super();
        this.normalizedMap = new Map(Array.from(realpathMap.entries(), ([k, v]) => [k.replace(/\\/g, '/'), v]));
    }

    override async realpath(targetPath: string): Promise<string> {
        this.realpathCalls.push(targetPath);
        const mapped = this.normalizedMap.get(targetPath.replace(/\\/g, '/'));
        if (mapped !== undefined) {
            return mapped;
        }
        throw Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
    }
}

class WinDriveStubProcess extends NodeHostProcess {
    public rootCalls = 0;

    constructor(private readonly rootOutput: string) {
        super();
    }

    override async execFile(
        file: string,
        args: readonly string[],
        options?: ProcessExecOptions,
    ): Promise<ProcessResult> {
        if (args.includes('root')) {
            this.rootCalls++;
            return { stdout: `${this.rootOutput}\n`, stderr: '', exitCode: 0 };
        }
        return super.execFile(file, args, options);
    }
}

describe('JjService Symlinked workspaceRoot', () => {
    let repo: TestRepo;

    beforeEach(() => {
        repo = new TestRepo();
        repo.init();
    });

    afterEach(async () => {
        await repo.dispose();
    });

    test('toRelative and toRepoRelative resolve realpath, symlink, deleted, and dotdot paths under symlinked workspaceRoot', async () => {
        using tempContainer = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-sym-paths-'));
        const tempSymlink = path.join(tempContainer.path, 'ws-link');
        const otherSymlink = path.join(tempContainer.path, 'other-ws-link');
        const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
        using _wsLink = new ScopedSymlink(tempSymlink, repo.path, symlinkType);
        using _otherLink = new ScopedSymlink(otherSymlink, repo.path, symlinkType);

        repo.writeFile('sub/file.txt', 'hello\n');
        repo.writeFile('..notes.txt', 'dotdot\n');

        const symlinkJj = new JjService(tempSymlink, NO_OP_LOGGER);
        const helpers = exposePrivate<JjServicePathHelpers>(symlinkJj);

        // Realpath inputs (the failure mode before #323)
        expect(await helpers.toRelative(path.join(repo.path, 'sub', 'file.txt'))).toBe('sub/file.txt');
        expect(await helpers.toRepoRelative(path.join(repo.path, 'sub', 'file.txt'))).toBe('sub/file.txt');

        // Symlinked inputs (same symlink and alternate symlink)
        expect(await helpers.toRelative(path.join(tempSymlink, 'sub', 'file.txt'))).toBe('sub/file.txt');
        expect(await helpers.toRepoRelative(path.join(tempSymlink, 'sub', 'file.txt'))).toBe('sub/file.txt');
        expect(await helpers.toRelative(path.join(otherSymlink, 'sub', 'file.txt'))).toBe('sub/file.txt');
        expect(await helpers.toRepoRelative(path.join(otherSymlink, 'sub', 'file.txt'))).toBe('sub/file.txt');

        // Deleted / non-existent leaf files climb to nearest existing directory
        expect(await helpers.toRelative(path.join(repo.path, 'sub', 'deleted.txt'))).toBe('sub/deleted.txt');
        expect(await helpers.toRepoRelative(path.join(repo.path, 'sub', 'deleted.txt'))).toBe('sub/deleted.txt');

        // Files whose names start with `..` are treated as inside workspace
        expect(await helpers.toRelative(path.join(repo.path, '..notes.txt'))).toBe('..notes.txt');
        expect(await helpers.toRepoRelative(path.join(repo.path, '..notes.txt'))).toBe('..notes.txt');
        expect(await helpers.toRelative(path.join(tempSymlink, '..notes.txt'))).toBe('..notes.txt');

        // Relative and fileset inputs pass through without mangling
        expect(await helpers.toRelative('sub/file.txt')).toBe('sub/file.txt');
        expect(await helpers.toRepoRelative('sub/file.txt')).toBe('sub/file.txt');
        expect(await helpers.toRelative('root-file:"sub/file.txt"')).toBe('root-file:"sub/file.txt"');
    });

    test('toRelative and toRepoRelative normalize Windows drive-letter casing and cross-drive paths', async () => {
        const directService = new JjService('C:\\repo', NO_OP_LOGGER);
        const directHelpers = exposePrivate<JjServicePathHelpers>(directService);
        expect(await directHelpers.toRelative('c:/repo/sub/file.txt')).toBe('sub/file.txt');

        const stubFs = new WinDriveStubFs(
            new Map([
                ['C:\\sym-repo', 'c:\\real-repo'],
                ['C:\\real-repo', 'C:\\real-repo'],
                ['D:\\junction', 'c:\\real-repo'],
                ['D:\\junction\\sub\\file.txt', 'c:\\real-repo\\sub\\file.txt'],
                ['C:\\real-repo\\sub\\file.txt', 'C:\\real-repo\\sub\\file.txt'],
            ]),
        );
        const stubProcess = new WinDriveStubProcess('C:\\real-repo');
        const stubSystem = new NodeHostSystem({ fs: stubFs, process: stubProcess });
        const symlinkService = new JjService('C:\\sym-repo', NO_OP_LOGGER, { system: stubSystem });
        const symlinkHelpers = exposePrivate<JjServicePathHelpers>(symlinkService);

        // toRelative resolves workspaceReal without spawning `jj root`
        expect(await symlinkHelpers.toRelative('C:\\real-repo\\sub\\file.txt')).toBe('sub/file.txt');
        expect(stubProcess.rootCalls).toBe(0);

        // normRepoReal ('c:/real-repo') === normWorkspaceReal ('c:/real-repo') despite differing casing
        expect(await symlinkHelpers.toRepoRelative('sub/file.txt')).toBe('sub/file.txt');
        expect(await symlinkHelpers.toRelative('D:\\junction\\sub\\file.txt')).toBe('sub/file.txt');
        expect(await symlinkHelpers.toRepoRelative('D:\\junction\\sub\\file.txt')).toBe('sub/file.txt');

        // Subdirectory/deleted-file climb through D:\junction -> c:\real-repo without leaf mapping
        expect(await symlinkHelpers.toRelative('D:\\junction\\sub\\deleted.txt')).toBe('sub/deleted.txt');
        expect(await symlinkHelpers.toRepoRelative('D:\\junction\\sub\\deleted.txt')).toBe('sub/deleted.txt');

        // Non-existent path on Windows drive terminates cleanly at drive root without probing '/'
        await symlinkHelpers.toRelative('C:\\nonexistent\\deleted.txt');
        expect(stubFs.realpathCalls).not.toContain('/');

        expect(await symlinkHelpers.toRepoRelative('A:b.txt')).toBe('A:b.txt');
    });

    test.skipIf(process.platform === 'win32')(
        'tracked leaf symlinks inside repository are not dereferenced under symlinked workspaceRoot',
        async () => {
            using tempContainer = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-leaf-sym-'));
            const tempSymlink = path.join(tempContainer.path, 'ws-link');
            const otherSymlink = path.join(tempContainer.path, 'other-link');
            using _wsLink = new ScopedSymlink(tempSymlink, repo.path, 'dir');
            using _otherLink = new ScopedSymlink(otherSymlink, repo.path, 'dir');

            const outsideTarget = path.join(tempContainer.path, 'outside.txt');
            fs.writeFileSync(outsideTarget, 'outside target\n', 'utf-8');

            repo.writeFile('target.txt', 'internal target\n');
            fs.symlinkSync('target.txt', path.join(repo.path, 'sym-internal.txt'));
            fs.symlinkSync(outsideTarget, path.join(repo.path, 'sym-external.txt'));
            repo.snapshot();
            repo.describe('parent with symlinks');

            repo.new();
            fs.unlinkSync(path.join(repo.path, 'sym-internal.txt'));
            fs.symlinkSync('target-v2.txt', path.join(repo.path, 'sym-internal.txt'));
            repo.snapshot();

            const symlinkJj = new JjService(tempSymlink, NO_OP_LOGGER);
            const helpers = exposePrivate<JjServicePathHelpers>(symlinkJj);

            for (const baseRoot of [tempSymlink, repo.path, otherSymlink]) {
                expect(await helpers.toRelative(path.join(baseRoot, 'sym-internal.txt'))).toBe('sym-internal.txt');
                expect(await helpers.toRepoRelative(path.join(baseRoot, 'sym-internal.txt'))).toBe('sym-internal.txt');
                expect(await helpers.toRelative(path.join(baseRoot, 'sym-external.txt'))).toBe('sym-external.txt');
                expect(await helpers.toRepoRelative(path.join(baseRoot, 'sym-external.txt'))).toBe('sym-external.txt');
            }

            const realInternalSym = path.join(repo.path, 'sym-internal.txt');
            const diffOutput = await symlinkJj.getDiff('@', realInternalSym);
            expect(diffOutput).toContain('sym-internal.txt');
            expect(diffOutput).toContain('target-v2.txt');

            await symlinkJj.restore([realInternalSym]);
            expect(fs.readlinkSync(path.join(repo.path, 'sym-internal.txt'))).toBe('target.txt');
            expect(fs.readFileSync(path.join(repo.path, 'target.txt'), 'utf-8')).toBe('internal target\n');
        },
    );

    test('setFileContent and setFilesContent write files with realpath inputs under symlinked workspaceRoot', async () => {
        using tempContainer = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-sym-write-'));
        const tempSymlink = path.join(tempContainer.path, 'ws-link');
        using _wsLink = new ScopedSymlink(tempSymlink, repo.path, process.platform === 'win32' ? 'junction' : 'dir');

        const ids = await buildGraph(repo, [
            {
                label: 'parent',
                description: 'parent',
                files: { 'sub/a.txt': 'orig a\n', 'sub/b.txt': 'orig b\n' },
            },
            { label: 'child', parents: ['parent'], description: 'child', isCurrentWorkingCopy: true },
        ]);

        const symlinkJj = new JjService(tempSymlink, NO_OP_LOGGER);

        await symlinkJj.setFileContent(ids.parent.changeId, path.join(repo.path, 'sub', 'a.txt'), 'single a\n');
        expect(repo.getFileContent(ids.parent.changeId, 'sub/a.txt')).toBe('single a\n');

        await symlinkJj.setFilesContent(
            ids.parent.changeId,
            new Map([
                [path.join(repo.path, 'sub', 'a.txt'), 'batch a\n'],
                [path.join(repo.path, 'sub', 'b.txt'), 'batch b\n'],
            ]),
        );
        expect(repo.getFileContent(ids.parent.changeId, 'sub/a.txt')).toBe('batch a\n');
        expect(repo.getFileContent(ids.parent.changeId, 'sub/b.txt')).toBe('batch b\n');
    });

    test('squashSelectionIntoParent moves selected lines using realpath under symlinked workspaceRoot', async () => {
        using tempContainer = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-sym-partial-'));
        const tempSymlink = path.join(tempContainer.path, 'ws-link');
        using _wsLink = new ScopedSymlink(tempSymlink, repo.path, process.platform === 'win32' ? 'junction' : 'dir');

        const ids = await buildGraph(repo, [
            {
                label: 'parent',
                description: 'parent',
                files: { 'sub/partial.txt': 'line 0\nline 1\n' },
            },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: { 'sub/partial.txt': 'line 0\nline 1\nline 2\nline 3\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        const symlinkJj = new JjService(tempSymlink, NO_OP_LOGGER);
        const realFilePath = path.join(repo.path, 'sub', 'partial.txt');

        await symlinkJj.squashSelectionIntoParent(realFilePath, [{ startLine: 2, endLine: 2 }], ids.child.changeId);

        expect(repo.getFileContent(ids.parent.changeId, 'sub/partial.txt')).toBe('line 0\nline 1\nline 2\n');
        expect(repo.getFileContent(ids.child.changeId, 'sub/partial.txt')).toBe('line 0\nline 1\nline 2\nline 3\n');

        const remainingDiff = await symlinkJj.getDiff(ids.child.changeId, realFilePath);
        expect(remainingDiff).not.toContain('+line 2');
        expect(remainingDiff).toContain('+line 3');
    });

    test('getFileContent, getDiff, restore, squashRevision, and absorb work with realpaths under symlinked workspaceRoot', async () => {
        using tempContainer = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-sym-ops-'));
        const tempSymlink = path.join(tempContainer.path, 'ws-link');
        using _wsLink = new ScopedSymlink(tempSymlink, repo.path, process.platform === 'win32' ? 'junction' : 'dir');

        const ids = await buildGraph(repo, [
            {
                label: 'parent',
                description: 'parent',
                files: {
                    'sub/tracked.txt': 'v1\n',
                    'sub/unchanged.txt': 'constant\n',
                    'sub/restore-me.txt': 'initial restore\n',
                    'sub/deleted-restore.txt': 'restore deleted\n',
                    'sub/squash-me.txt': 'parent squash\n',
                    'sub/absorb-me.txt': 'line1\nline2\n',
                },
            },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: {
                    'sub/tracked.txt': 'v2\n',
                    'sub/restore-me.txt': 'modified restore\n',
                    'sub/squash-me.txt': 'child squash\n',
                    'sub/absorb-me.txt': 'line1\nline2 absorbed\n',
                },
                isCurrentWorkingCopy: true,
            },
        ]);
        repo.deleteFile('sub/deleted-restore.txt');

        const symlinkJj = new JjService(tempSymlink, NO_OP_LOGGER);

        // getFileContent (cached diff hit + fallback jj file show for unchanged file)
        expect(await symlinkJj.getFileContent(path.join(repo.path, 'sub', 'tracked.txt'), ids.parent.changeId)).toBe(
            'v1\n',
        );
        expect(await symlinkJj.getFileContent(path.join(repo.path, 'sub', 'unchanged.txt'), ids.child.changeId)).toBe(
            'constant\n',
        );

        // getDiff
        const diff = await symlinkJj.getDiff(ids.child.changeId, path.join(repo.path, 'sub', 'tracked.txt'));
        expect(diff).toContain('-v1');
        expect(diff).toContain('+v2');

        // restore (both modified file and deleted file passed by realpath)
        await symlinkJj.restore([
            path.join(repo.path, 'sub', 'restore-me.txt'),
            path.join(repo.path, 'sub', 'deleted-restore.txt'),
        ]);
        expect(fs.readFileSync(path.join(repo.path, 'sub', 'restore-me.txt'), 'utf-8')).toBe('initial restore\n');
        expect(fs.readFileSync(path.join(repo.path, 'sub', 'deleted-restore.txt'), 'utf-8')).toBe('restore deleted\n');

        // squashRevision
        await symlinkJj.squashRevision({ paths: [path.join(repo.path, 'sub', 'squash-me.txt')] });
        expect(repo.getFileContent('@-', 'sub/squash-me.txt')).toBe('child squash\n');

        // absorb
        await symlinkJj.absorb({ paths: [path.join(repo.path, 'sub', 'absorb-me.txt')] });
        expect(repo.getFileContent('@-', 'sub/absorb-me.txt')).toBe('line1\nline2 absorbed\n');
    });

    test('secondary jj workspace accessed via symlinked workspaceRoot where repoRoot !== workspaceRoot', async () => {
        using tempContainer = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-sym-secws-'));
        const baseIds = await buildGraph(repo, [
            {
                label: 'base',
                description: 'base',
                files: {
                    'sub/ws.txt': 'base ws\nline2\n',
                    'sub/unchanged.txt': 'same\n',
                    'sub/restore.txt': 'base restore\n',
                    'sub/squash.txt': 'base squash\n',
                    'sub/absorb.txt': 'keep\nchange\n',
                },
            },
        ]);

        const secondWsPath = path.join(tempContainer.path, 'second_ws');
        const secondRepo = repo.workspaceAdd('second_ws', baseIds.base.changeId, secondWsPath);
        try {
            // Add a parent commit with its own file edits in secondRepo and a working copy child commit on top
            secondRepo.writeFile('sub/ws-edit.txt', 'initial ws edit\n');
            secondRepo.writeFile('sub/absorb.txt', 'keep\nchange\n');
            secondRepo.snapshot();
            secondRepo.describe('ws parent');
            const wsParentId = secondRepo.getChangeId('@');
            secondRepo.new([wsParentId], 'ws child');
            secondRepo.writeFile('sub/ws.txt', 'base ws\nline2\nline3\nline4\n');
            secondRepo.writeFile('sub/restore.txt', 'modified restore\n');
            secondRepo.writeFile('sub/squash.txt', 'child squash\n');
            secondRepo.writeFile('sub/absorb.txt', 'keep\nchange absorbed\n');
            secondRepo.snapshot();

            const wsSymlink = path.join(tempContainer.path, 'second-ws-link');
            using _wsLink = new ScopedSymlink(
                wsSymlink,
                secondRepo.path,
                process.platform === 'win32' ? 'junction' : 'dir',
            );

            const secJj = new JjService(wsSymlink, NO_OP_LOGGER);
            const helpers = exposePrivate<JjServicePathHelpers>(secJj);

            // jj root returns the canonical secondRepo.path, which differs from symlink workspaceRoot
            const discoveredRepoRoot = await secJj.getRepoRoot();
            expect(discoveredRepoRoot).not.toBe(secJj.workspaceRoot);
            expect(discoveredRepoRoot).toBeSameFsPath(secondRepo.path);
            expect(await secJj.getRepoStorePath()).toBeSameFsPath(path.join(repo.path, '.jj', 'repo'));
            expect(await secJj.getMainWorkspaceRoot()).toBeSameFsPath(repo.path);

            const realWsFile = path.join(secondRepo.path, 'sub', 'ws.txt');
            expect(await helpers.toRelative(realWsFile)).toBe('sub/ws.txt');
            expect(await helpers.toRepoRelative(realWsFile)).toBe('sub/ws.txt');

            expect(await secJj.getFileContent(path.join(secondRepo.path, 'sub', 'unchanged.txt'), '@')).toBe('same\n');
            expect(await secJj.getDiff('@', realWsFile)).toContain('+line3');

            await secJj.setFileContent(wsParentId, path.join(secondRepo.path, 'sub', 'ws-edit.txt'), 'edited\n');
            expect(secondRepo.getFileContent(wsParentId, 'sub/ws-edit.txt')).toBe('edited\n');

            await secJj.squashSelectionIntoParent(realWsFile, [{ startLine: 2, endLine: 2 }], '@');
            expect(secondRepo.getFileContent(wsParentId, 'sub/ws.txt')).toBe('base ws\nline2\nline3\n');
            const postSquashDiff = await secJj.getDiff('@', realWsFile);
            expect(postSquashDiff).not.toContain('+line3');
            expect(postSquashDiff).toContain('+line4');

            await secJj.restore([path.join(secondRepo.path, 'sub', 'restore.txt')]);
            expect(fs.readFileSync(path.join(secondRepo.path, 'sub', 'restore.txt'), 'utf-8')).toBe('base restore\n');

            await secJj.squashRevision({ paths: [path.join(secondRepo.path, 'sub', 'squash.txt')] });
            expect(secondRepo.getFileContent(wsParentId, 'sub/squash.txt')).toBe('child squash\n');

            await secJj.absorb({ paths: [path.join(secondRepo.path, 'sub', 'absorb.txt')] });
            expect(secondRepo.getFileContent(wsParentId, 'sub/absorb.txt')).toBe('keep\nchange absorbed\n');
        } finally {
            await secondRepo.dispose();
        }
    });

    test('symlinked subdirectory workspaceRoot maps distinct repoReal and workspaceReal paths', async () => {
        using tempContainer = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-sym-subdir-'));
        const subDir = path.join(repo.path, 'nested', 'app');
        fs.mkdirSync(subDir, { recursive: true });
        const subSymlink = path.join(tempContainer.path, 'sub-link');
        using _subLink = new ScopedSymlink(subSymlink, subDir, process.platform === 'win32' ? 'junction' : 'dir');

        const ids = await buildGraph(repo, [
            {
                label: 'parent',
                description: 'parent',
                files: {
                    'nested/app/item.txt': 'l0\nl1\n',
                    'nested/app/restore.txt': 'orig\n',
                },
            },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: {
                    'nested/app/item.txt': 'l0\nl1\nl2\nl3\n',
                    'nested/app/restore.txt': 'mod\n',
                },
                isCurrentWorkingCopy: true,
            },
        ]);

        const subJj = new JjService(subSymlink, NO_OP_LOGGER);
        const helpers = exposePrivate<JjServicePathHelpers>(subJj);
        const realItemPath = path.join(subDir, 'item.txt');

        expect(await helpers.toRelative(realItemPath)).toBe('item.txt');
        expect(await helpers.toRepoRelative(realItemPath)).toBe('nested/app/item.txt');
        expect(await helpers.toRepoRelative('item.txt')).toBe('nested/app/item.txt');

        await subJj.setFilesContent(ids.parent.changeId, new Map([[realItemPath, 'l0\nl1\n']]));
        await subJj.squashSelectionIntoParent(realItemPath, [{ startLine: 2, endLine: 2 }], ids.child.changeId);
        expect(repo.getFileContent(ids.parent.changeId, 'nested/app/item.txt')).toBe('l0\nl1\nl2\n');
        expect(await subJj.getDiff(ids.child.changeId, realItemPath)).toContain('+l3');

        await subJj.restore([path.join(subDir, 'restore.txt')]);
        expect(fs.readFileSync(path.join(subDir, 'restore.txt'), 'utf-8')).toBe('orig\n');
    });

    test('outside-root missing path performs a single ancestor realpath walk', async () => {
        using tempContainer = new ScopedTempDir(path.join(os.tmpdir(), 'jj-view-single-walk-'));
        const wsSymlink = path.join(tempContainer.path, 'ws-link');
        using _wsLink = new ScopedSymlink(wsSymlink, repo.path, process.platform === 'win32' ? 'junction' : 'dir');

        const realpathCalls: string[] = [];
        class TrackingFs extends NodeHostFs {
            override async realpath(targetPath: string): Promise<string> {
                realpathCalls.push(targetPath);
                return super.realpath(targetPath);
            }
        }

        const service = new JjService(wsSymlink, NO_OP_LOGGER, {
            system: new NodeHostSystem({ fs: new TrackingFs() }),
        });
        const helpers = exposePrivate<JjServicePathHelpers>(service);

        const outsideMissing = path.join(tempContainer.path, 'missing-a', 'missing-b', 'ghost.txt');
        const rel = await helpers.toRelative(outsideMissing);
        expect(rel).toContain('ghost.txt');

        // Each missing ancestor segment and leaf must be probed at most once
        expect(realpathCalls.filter((p) => p.endsWith('ghost.txt'))).toHaveLength(1);
        expect(realpathCalls.filter((p) => p.endsWith('missing-b'))).toHaveLength(1);
        expect(realpathCalls.filter((p) => p.endsWith('missing-a'))).toHaveLength(1);
    });

    test('isImmutableCommitId accepts only full 40-hex or 64-hex IDs', () => {
        expect(isImmutableCommitId('a'.repeat(40))).toBe(true);
        expect(isImmutableCommitId('0123456789ABCDEF'.repeat(4))).toBe(true);
        expect(isImmutableCommitId('a'.repeat(39))).toBe(false);
        expect(isImmutableCommitId('a'.repeat(12))).toBe(false);
        expect(isImmutableCommitId('a'.repeat(65))).toBe(false);
        expect(isImmutableCommitId('k'.repeat(32))).toBe(false);
        expect(isImmutableCommitId('@')).toBe(false);
        expect(isImmutableCommitId('@-')).toBe(false);
        expect(isImmutableCommitId('main')).toBe(false);
        expect(isImmutableCommitId('present(@)')).toBe(false);
        expect(isImmutableCommitId(`${'a'.repeat(40)}:file.txt`)).toBe(false);
    });

    test('caches immutable git metadata across clearCache() while evicting mutable/short/negative entries', async () => {
        const ids = await buildGraph(repo, [
            { label: 'base', description: 'base', files: { 'a.txt': 'v1\n' } },
            { label: 'child', parents: ['base'], description: 'child', files: { 'a.txt': 'v2\n' } },
        ]);

        const gitCalls: string[][] = [];
        const jjCalls: string[][] = [];
        class RecordingProcess extends NodeHostProcess {
            override async execFile(
                file: string,
                args: readonly string[],
                options?: ProcessExecOptions,
            ): Promise<ProcessResult> {
                if (file === 'git') {
                    gitCalls.push([...args]);
                } else {
                    jjCalls.push([...args]);
                }
                return super.execFile(file, args, options);
            }
        }
        const service = new JjService(repo.path, NO_OP_LOGGER, {
            system: new NodeHostSystem({ process: new RecordingProcess() }),
        });

        try {
            const fullBase = ids.base.commitId;
            const fullChild = ids.child.commitId;
            const shortChild = fullChild.slice(0, 12);

            await service.getGitBlobHashes(fullChild, ['a.txt']);
            await service.getGitCommitDetails(fullChild);
            await service.getGitCommitDetails(shortChild);
            await service.getGitRangeFiles(fullBase, fullChild);
            await service.getCommitDiffHunks(fullBase, fullChild, ['a.txt']);
            await service.getCommitDiffHunks('nonexistent-a', 'nonexistent-b', ['a.txt']);

            // Warm revsets.log cache
            await service.getLog({ omitChanges: true, includeNearestVisibleAncestors: true });

            const countGitCmd = (sub: string) => gitCalls.filter((args) => args.includes(sub)).length;
            const countRevsetConfig = () => jjCalls.filter((args) => args.includes('revsets.log')).length;
            const gitRootBefore = jjCalls.filter((args) => args.includes('git') && args.includes('root')).length;
            const lsTreeBefore = countGitCmd('ls-tree');
            const diffTreeBefore = countGitCmd('diff-tree');
            const rangeBefore = gitCalls.filter((args) => args.includes(`${fullBase}...${fullChild}`)).length;
            const diffHunksBefore = jjCalls.filter((args) => args.includes('--context=0')).length;
            const revsetBefore = countRevsetConfig();

            await service.clearCache();

            // Immutable entries + non-null gitRoot + revsets.log survive automatic clearCache()
            await service.getGitBlobHashes(fullChild, ['a.txt']);
            await service.getGitCommitDetails(fullChild);
            await service.getGitRangeFiles(fullBase, fullChild);
            await service.getCommitDiffHunks(fullBase, fullChild, ['a.txt']);
            await service.getLog({ omitChanges: true, includeNearestVisibleAncestors: true });

            expect(jjCalls.filter((args) => args.includes('git') && args.includes('root')).length).toBe(gitRootBefore);
            expect(countGitCmd('ls-tree')).toBe(lsTreeBefore);
            expect(countGitCmd('diff-tree')).toBe(diffTreeBefore);
            expect(gitCalls.filter((args) => args.includes(`${fullBase}...${fullChild}`)).length).toBe(rangeBefore);
            expect(jjCalls.filter((args) => args.includes('--context=0')).length).toBe(diffHunksBefore);
            expect(countRevsetConfig()).toBe(revsetBefore);

            // Short hex prefix and negative diffHunks entries were cleared
            await service.getGitCommitDetails(shortChild);
            expect(countGitCmd('diff-tree')).toBe(diffTreeBefore + 1);
            await service.getCommitDiffHunks('nonexistent-a', 'nonexistent-b', ['a.txt']);
            expect(jjCalls.filter((args) => args.includes('--context=0')).length).toBe(diffHunksBefore + 1);

            // includeConfig clears revsets.log
            await service.clearCache({ includeConfig: true });
            await service.getLog({ omitChanges: true, includeNearestVisibleAncestors: true });
            expect(countRevsetConfig()).toBe(revsetBefore + 1);

            // includeImmutable clears even full commit_id caches
            await service.clearCache({ includeImmutable: true });
            await service.getGitCommitDetails(fullChild);
            expect(countGitCmd('diff-tree')).toBe(diffTreeBefore + 2);
        } finally {
            await service.dispose();
        }
    });

    test('getConfiguredLogRevset returns trimmed configured revsets.log, refreshes after clearConfigCache, and falls back when empty', async () => {
        const service = new JjService(repo.path);
        try {
            // Unset returns jj's built-in default (or fallback revset on jj versions without a default)
            const defaultRevset = await service.getConfiguredLogRevset();
            expect(defaultRevset.trim().length).toBeGreaterThan(0);

            // Configure revsets.log with surrounding whitespace; cached until clearConfigCache()
            repo.config('revsets.log', '  @ | @-  ');
            expect(await service.getConfiguredLogRevset()).toBe(defaultRevset);
            service.clearConfigCache();
            expect(await service.getConfiguredLogRevset()).toBe('@ | @-');

            // Whitespace-only value falls back to default
            repo.removeConfig('revsets.log');
            repo.config('revsets.log', '   ');
            service.clearConfigCache();
            expect(await service.getConfiguredLogRevset()).toBe(
                'present(@) | ancestors(immutable_heads().., 2) | trunk()',
            );
        } finally {
            await service.dispose();
        }
    });

    test('populates secondary log entry index from omitChanges: false and handles divergence safely', async () => {
        const ids = await buildGraph(repo, [
            { label: 'base', description: 'base', files: { 'a.txt': 'v1\n' } },
            {
                label: 'wc',
                parents: ['base'],
                description: 'wc',
                files: { 'a.txt': 'v2\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        let logCalls = 0;
        class CountingProcess extends NodeHostProcess {
            override async execFile(
                file: string,
                args: readonly string[],
                options?: ProcessExecOptions,
            ): Promise<ProcessResult> {
                if (file === 'jj' && args.includes('log')) {
                    logCalls++;
                }
                return super.execFile(file, args, options);
            }
        }
        const service = new JjService(repo.path, NO_OP_LOGGER, {
            system: new NodeHostSystem({ process: new CountingProcess() }),
        });

        try {
            const entries = await service.getLog({ revision: '@ | ancestors(@, 2)', omitChanges: false });
            expect(entries.length).toBeGreaterThanOrEqual(2);
            expect(logCalls).toBe(1);

            // Lookup by commit_id, change_id, @, and limit: 2 all hit the secondary index without spawning jj
            const byCommit = await service.getLog({ revision: ids.wc.commitId, limit: 1, omitChanges: true });
            const byChange = await service.getLog({ revision: ids.wc.changeId, limit: 2, omitChanges: true });
            const byAt = await service.getLog({ revision: '@', limit: 1, omitChanges: true });
            expect(byCommit[0]?.changes).toBeUndefined();
            expect(byChange[0]?.commit_id).toBe(ids.wc.commitId);
            expect(byAt[0]?.commit_id).toBe(ids.wc.commitId);
            expect(logCalls).toBe(1);

            // clearCache() always clears all metadata caches
            await service.clearCache();
            expect(service.hasCachedLogEntry(ids.wc.commitId)).toBe(false);
            expect(service.hasCachedLogEntry(ids.wc.changeId)).toBe(false);
            expect(service.hasCachedLogEntry('@')).toBe(false);

            // External op advancing op_heads without clearCache() invalidates @ and change_id entries
            await service.getLog({ revision: '@', limit: 1, omitChanges: true });
            expect(service.hasCachedLogEntry('@')).toBe(true);
            repo.describe('externally updated wc', '@');
            const refreshedByAt = await service.getLog({ revision: '@', limit: 1, omitChanges: true });
            const refreshedByChange = await service.getLog({
                revision: ids.wc.changeId,
                limit: 1,
                omitChanges: true,
            });
            expect(refreshedByAt[0]?.description.trim()).toBe('externally updated wc');
            expect(refreshedByChange[0]?.description.trim()).toBe('externally updated wc');

            // Verify divergent commit marks bare change_id ambiguous while indexing qualified change_id/offset
            repo.describe('div-1', ids.base.changeId);
            // Force divergence by rewriting an ancestor via an earlier op history snapshot
            const opId = cp
                .execFileSync('jj', ['--no-pager', 'op', 'log', '--no-graph', '-n', '2', '-T', 'id ++ "\\n"'], {
                    cwd: repo.path,
                    encoding: 'utf8',
                })
                .trim()
                .split('\n')[1];
            cp.execFileSync('jj', ['--no-pager', '--at-op', opId, 'describe', '-r', ids.base.changeId, '-m', 'div-a'], {
                cwd: repo.path,
            });
            const divEntries = await service.getLog({ revision: `change_id(${ids.base.changeId})`, omitChanges: true });
            expect(divEntries.length).toBeGreaterThanOrEqual(2);
            const divergent = divEntries.filter((e) => e.is_divergent);
            expect(divergent.length).toBeGreaterThanOrEqual(2);
            expect(service.hasCachedLogEntry(ids.base.changeId)).toBe(false);
            expect(service.hasCachedLogEntry(divergent[0].change_id)).toBe(true);
        } finally {
            await service.dispose();
        }
    });

    test('hasChildren uses -n 1 and reports presence accurately', async () => {
        const ids = await buildGraph(repo, [
            { label: 'parent', description: 'parent', files: { 'a.txt': 'v1\n' } },
            { label: 'child1', parents: ['parent'], description: 'child1', files: { 'b.txt': '1\n' } },
            { label: 'child2', parents: ['parent'], description: 'child2', files: { 'c.txt': '2\n' } },
        ]);
        const recordedArgs: string[][] = [];
        class RecordingProcess extends NodeHostProcess {
            override async execFile(
                file: string,
                args: readonly string[],
                options?: ProcessExecOptions,
            ): Promise<ProcessResult> {
                if (file === 'jj') {
                    recordedArgs.push([...args]);
                }
                return super.execFile(file, args, options);
            }
        }
        const service = new JjService(repo.path, NO_OP_LOGGER, {
            system: new NodeHostSystem({ process: new RecordingProcess() }),
        });

        try {
            expect(await service.hasChildren(ids.parent.changeId)).toBe(true);
            expect(await service.hasChildren(ids.child1.changeId)).toBe(false);
            expect(recordedArgs).toHaveLength(2);
            expect(recordedArgs[0]).toContain('-n');
            expect(recordedArgs[0]).toContain('1');
        } finally {
            await service.dispose();
        }
    });
});
