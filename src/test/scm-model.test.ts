/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CodeForgeRegistry } from '../core/code-forge-registry';
import type { ProcessExecOptions, ProcessResult } from '../core/host/host-system';
import { NodeHostProcess, NodeHostSystem } from '../core/host/node-host-system';
import { ScmContextValue } from '../core/jj-context-keys';
import { JjRepositoryManager } from '../core/jj-repository-manager';
import { ScmModel, type ScmSnapshot } from '../core/scm-model';
import { Uri } from '../core/uri-utils';
import { FakeHostEnvironment } from './fake-host-environment';
import { buildGraph, type CommitDefinition, TestRepo } from './test-repo';
import { createMockLogOutputChannel } from './test-utils';

describe('ScmModel Domain Unit Tests', () => {
    let testRepo: TestRepo;
    let repositoryManager: JjRepositoryManager;
    let host: FakeHostEnvironment;
    let scmModel: ScmModel;

    beforeEach(async () => {
        vi.clearAllMocks();
        testRepo = new TestRepo();
        testRepo.init();

        const registry = new CodeForgeRegistry();
        const outputChannel = createMockLogOutputChannel({
            appendLine: () => {},
        });
        host = new FakeHostEnvironment();
        host.workspace.addFolder(Uri.file(testRepo.path));

        repositoryManager = new JjRepositoryManager(registry, outputChannel, host);

        const repo = await repositoryManager.maybeRegisterRepositoryContainingUri(Uri.file(testRepo.path));
        if (!repo) {
            throw new Error('Failed to register repo in test');
        }
        await repo.watcher.dispose();
        await repo.activeRefresh;

        scmModel = new ScmModel(repo, outputChannel);
    });

    afterEach(async () => {
        scmModel?.dispose();
        await repositoryManager?.dispose();
        await testRepo?.dispose();
    });

    test('computes working copy changes and fires onDidChangeSnapshot', async () => {
        const snapshots: ScmSnapshot[] = [];
        scmModel.onDidChangeSnapshot((s) => {
            snapshots.push(s);
        });

        testRepo.writeFile('test.txt', 'hello world\n');
        await scmModel.updateSnapshot({ reason: 'test write' });

        expect(snapshots.length).toBeGreaterThan(0);
        const lastSnapshot = snapshots[snapshots.length - 1];
        expect(lastSnapshot.workingCopyChanges.length).toBeGreaterThanOrEqual(1);
        expect(lastSnapshot.workingCopyChanges.some((c) => c.path.includes('test.txt'))).toBe(true);
        expect(lastSnapshot.workingCopyCount).toBeGreaterThanOrEqual(1);
    });

    test('detects mutable ancestors and builds ancestor entries', async () => {
        await buildGraph(testRepo, [
            { label: 'c1', description: 'first ancestor commit', files: { 'file1.txt': 'c1 content\n' } },
            {
                label: 'c2',
                parents: ['c1'],
                description: 'second ancestor commit',
                files: { 'file2.txt': 'c2 content\n' },
            },
            { label: 'c3', parents: ['c2'], description: 'working copy' },
        ]);

        await scmModel.updateSnapshot({ reason: 'graph created' });

        const snapshot = scmModel.snapshot;
        expect(snapshot).toBeDefined();
        expect(snapshot?.ancestors.length).toBeGreaterThanOrEqual(2);
        expect(snapshot?.ancestors[0].prefix).toBe('@-1');
        expect(snapshot?.ancestors[0].isMutable).toBe(true);
        expect(snapshot?.ancestors[0].changes.length).toBeGreaterThan(0);
        expect(snapshot?.ancestors[0].changes.some((c) => c.path.includes('file2.txt'))).toBe(true);
        expect(snapshot?.parentMutable).toBe(true);
    });

    test('formats working copy label with description subject when described and omits it when empty', async () => {
        await buildGraph(testRepo, [
            { label: 'parent', description: 'parent commit', files: { 'file.txt': 'v1\n' } },
            { label: 'wc', parents: ['parent'], description: '', isCurrentWorkingCopy: true },
        ]);

        await scmModel.updateSnapshot({ reason: 'undescribed working copy' });
        const emptySnapshot = scmModel.snapshot;
        expect(emptySnapshot?.currentEntry).toBeDefined();
        expect(emptySnapshot?.workingCopyLabel).toMatch(/^Working Copy: [a-z]+$/);

        await scmModel.setDescription('feat: add working copy label\n\nDetailed body line');
        const describedSnapshot = scmModel.snapshot;
        expect(describedSnapshot?.workingCopyLabel).toMatch(/^Working Copy: [a-z]+ - feat: add working copy label$/);

        await scmModel.setDescription('   \n  ');
        const clearedSnapshot = scmModel.snapshot;
        expect(clearedSnapshot?.workingCopyLabel).toMatch(/^Working Copy: [a-z]+$/);
    });

    test('tracks selected commit IDs and updates description', async () => {
        scmModel.handleSelectionChange(['commit-1', 'commit-2']);
        expect(scmModel.getSelectedCommitIds()).toEqual(['commit-1', 'commit-2']);

        await scmModel.setDescription('New working copy message');
        const log = await scmModel.jj.getLog({ revision: '@' });
        expect(log[0]?.description?.trim()).toBe('New working copy message');
    });

    test('getOriginalResourceUri builds full-path jj-view URIs matching file:// paths on modified files', async () => {
        const sharedLines = Array.from({ length: 10 }, (_, idx) => `line ${idx + 1}`).join('\n');
        await buildGraph(testRepo, [
            {
                label: 'base',
                description: 'base commit',
                files: {
                    'src/mod.txt': 'v1\n',
                    'legacy/old_name.txt': sharedLines,
                },
            },
            {
                label: 'wc',
                parents: ['base'],
                isCurrentWorkingCopy: true,
                files: {
                    'src/mod.txt': 'v2\n',
                    'modern/new_name.txt': `${sharedLines}\nline 11`,
                },
            },
        ]);
        testRepo.deleteFile('legacy/old_name.txt');
        await scmModel.updateSnapshot({ reason: 'modified and renamed files' });

        const modFileUri = Uri.file(path.resolve(testRepo.path, 'src/mod.txt'));
        const modOrigUri = scmModel.getOriginalResourceUri(modFileUri);
        expect(modOrigUri).toBeDefined();
        expect(modOrigUri?.scheme).toBe('jj-view');
        expect(modOrigUri?.path).toBe(modFileUri.path);

        const renamedFileUri = Uri.file(path.resolve(testRepo.path, 'modern/new_name.txt'));
        const renamedOrigUri = scmModel.getOriginalResourceUri(renamedFileUri);
        expect(renamedOrigUri).toBeDefined();
        expect(renamedOrigUri?.scheme).toBe('jj-view');
        expect(renamedOrigUri?.path).toBe(Uri.file(path.resolve(testRepo.path, 'legacy/old_name.txt')).path);
    });

    test('disposes safely and unsubscribes all listeners', () => {
        expect(() => {
            scmModel.dispose();
            scmModel.dispose();
        }).not.toThrow();
    });

    test('setRepository switches repository, fires onDidChangeRepository, and refreshes snapshot', async () => {
        const secondTestRepo = new TestRepo();
        secondTestRepo.init();
        secondTestRepo.writeFile('second-repo.txt', 'from second repo\n');
        secondTestRepo.describe('Second repo working copy');

        const registry = new CodeForgeRegistry();
        const outputChannel = createMockLogOutputChannel({
            appendLine: () => {},
        });
        const host = new FakeHostEnvironment();
        host.workspace.addFolder(Uri.file(secondTestRepo.path));

        const secondManager = new JjRepositoryManager(registry, outputChannel, host);
        try {
            const secondRepo = await secondManager.maybeRegisterRepositoryContainingUri(Uri.file(secondTestRepo.path));
            if (!secondRepo) {
                throw new Error('Failed to register second repo');
            }

            const repoChanges: string[] = [];
            scmModel.onDidChangeRepository((r) => {
                repoChanges.push(r.rootUri.fsPath);
            });
            scmModel.handleSelectionChange(['commit-a']);

            const snapshotPromise = new Promise<ScmSnapshot>((resolve) => {
                scmModel.onDidChangeSnapshot((s) => {
                    if (s.description === 'Second repo working copy') {
                        resolve(s);
                    }
                });
            });

            scmModel.setRepository(secondRepo);

            expect(scmModel.repo).toBe(secondRepo);
            expect(scmModel.getSelectedCommitIds()).toEqual([]);
            expect(repoChanges).toHaveLength(1);
            expect(repoChanges[0]).toBeSameFsPath(secondRepo.rootUri.fsPath);

            const nextSnapshot = await snapshotPromise;
            expect(nextSnapshot.description).toBe('Second repo working copy');
            expect(nextSnapshot.workingCopyChanges.some((c) => c.path.includes('second-repo.txt'))).toBe(true);
        } finally {
            await secondManager.dispose();
        }
    });

    test('scopes cached and focused repository state per workspace root when sharing storage', async () => {
        const parentDir = new TestRepo();
        const carrotRepo = new TestRepo(`${parentDir.path}/carrot`);
        carrotRepo.init();
        const jjViewRepo = new TestRepo(`${parentDir.path}/jj-view`);
        jjViewRepo.init();

        const registry = new CodeForgeRegistry();
        const outputChannel = createMockLogOutputChannel({
            appendLine: () => {},
        });

        // 1. Parent workspace (/code) discovers both carrot and jj-view, focusing carrot (alphabetically first)
        const parentHost = new FakeHostEnvironment();
        parentHost.workspace.addFolder(Uri.file(parentDir.path));
        const parentManager = new JjRepositoryManager(registry, outputChannel, parentHost);

        // 2. Child workspace (/code/jj-view) shares the same backing storage (as in sidecar daemon state.json)
        const childHost = new FakeHostEnvironment();
        childHost.storage = parentHost.storage;
        childHost.workspace.addFolder(Uri.file(jjViewRepo.path));
        const childManager = new JjRepositoryManager(registry, outputChannel, childHost);

        try {
            const cRepo = await parentManager.maybeRegisterRepositoryContainingUri(Uri.file(carrotRepo.path));
            const jRepo = await parentManager.maybeRegisterRepositoryContainingUri(Uri.file(jjViewRepo.path));
            expect(cRepo).toBeDefined();
            expect(jRepo).toBeDefined();
            parentManager.setFocusedRepository(cRepo);

            const childRegistered = await childManager.maybeRegisterRepositoryContainingUri(Uri.file(jjViewRepo.path));
            expect(childRegistered).toBeDefined();
            childManager.setFocusedRepository(childRegistered);

            // 3. Reload parent workspace from shared storage: should still focus carrot, not jj-view
            const reloadedParentHost = new FakeHostEnvironment();
            reloadedParentHost.storage = parentHost.storage;
            reloadedParentHost.workspace.addFolder(Uri.file(parentDir.path));
            const reloadedParentManager = new JjRepositoryManager(registry, outputChannel, reloadedParentHost);
            try {
                await reloadedParentManager.restoreCachedRepositories();
                expect(reloadedParentManager.repositories.length).toBe(2);
                expect(reloadedParentManager.focusedRepository?.rootUri.fsPath).toBeSameFsPath(carrotRepo.path);
            } finally {
                await reloadedParentManager.dispose();
            }
        } finally {
            await childManager.dispose();
            await parentManager.dispose();
        }
    });

    test('traverses past a merge at working copy via BFS and deduplicates shared ancestors (#668)', async () => {
        const ids = await buildGraph(testRepo, [
            { label: 'base', parents: ['root()'], description: 'base commit', files: { 'base.txt': 'base\n' } },
            { label: 'a1', parents: ['base'], description: 'branch A1', files: { 'a1.txt': 'a1\n' } },
            { label: 'a2', parents: ['a1'], description: 'branch A2', files: { 'a2.txt': 'a2\n' } },
            { label: 'b1', parents: ['base'], description: 'branch B1', files: { 'b1.txt': 'b1\n' } },
            {
                label: 'wc',
                parents: ['a2', 'b1'],
                description: 'merge wc',
                files: { 'wc.txt': 'wc\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        await scmModel.updateSnapshot({ reason: 'merge at wc' });
        const snapshot = scmModel.snapshot;
        expect(snapshot).toBeDefined();
        expect(snapshot?.parentMutable).toBe(false);
        expect(snapshot?.canSquashIntoAncestor).toBe(true);

        const commitIds = snapshot?.ancestors.map((a) => a.entry.commit_id) ?? [];
        expect(commitIds).toHaveLength(4);
        expect(new Set(commitIds).size).toBe(commitIds.length);
        for (const expectedId of [ids.a2.commitId, ids.b1.commitId, ids.a1.commitId, ids.base.commitId]) {
            expect(commitIds).toContain(expectedId);
        }
    });

    test('traverses past a merge below working copy and disables single-parent squash on merge ancestor (#668)', async () => {
        const ids = await buildGraph(testRepo, [
            { label: 'base', parents: ['root()'], description: 'base commit', files: { 'base.txt': 'base\n' } },
            { label: 'a1', parents: ['base'], description: 'branch A1', files: { 'a1.txt': 'a1\n' } },
            { label: 'b1', parents: ['base'], description: 'branch B1', files: { 'b1.txt': 'b1\n' } },
            { label: 'merge', parents: ['a1', 'b1'], description: 'merge commit', files: { 'm.txt': 'm\n' } },
            { label: 'wc', parents: ['merge'], description: 'wc', isCurrentWorkingCopy: true },
        ]);

        await scmModel.updateSnapshot({ reason: 'merge below wc' });
        const snapshot = scmModel.snapshot;
        const ancestors = snapshot?.ancestors ?? [];
        const commitIds = ancestors.map((a) => a.entry.commit_id);
        expect(commitIds).toHaveLength(4);
        expect(new Set(commitIds).size).toBe(commitIds.length);
        for (const expectedId of [ids.merge.commitId, ids.a1.commitId, ids.b1.commitId, ids.base.commitId]) {
            expect(commitIds).toContain(expectedId);
        }

        const mergeAncestor = ancestors.find((a) => a.entry.commit_id === ids.merge.commitId);
        expect(mergeAncestor?.canSquash).toBe(false);
        expect(mergeAncestor?.canSquashIntoAncestor).toBe(true);
    });

    test('traverses mutable branch of mixed immutable/mutable merge and excludes immutable parent (#668)', async () => {
        const ids = await buildGraph(testRepo, [
            { label: 'main', description: 'immutable main', files: { 'main.txt': 'main\n' } },
            { label: 'f1', parents: ['main'], description: 'feature 1', files: { 'f1.txt': 'f1\n' } },
            { label: 'f2', parents: ['f1'], description: 'feature 2', files: { 'f2.txt': 'f2\n' } },
            { label: 'merge', parents: ['main', 'f2'], description: 'mixed merge', files: { 'm.txt': 'm\n' } },
            { label: 'wc', parents: ['merge'], description: 'wc', isCurrentWorkingCopy: true },
        ]);
        testRepo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.main.commitId}")`);

        await scmModel.updateSnapshot({ reason: 'mixed merge' });
        const ancestors = scmModel.snapshot?.ancestors ?? [];
        const commitIds = ancestors.map((a) => a.entry.commit_id);
        expect(commitIds).not.toContain(ids.main.commitId);
        expect(commitIds).toContain(ids.merge.commitId);
        expect(commitIds).toContain(ids.f2.commitId);
        expect(commitIds).toContain(ids.f1.commitId);

        const mergeAncestor = ancestors.find((a) => a.entry.commit_id === ids.merge.commitId);
        expect(mergeAncestor?.canSquash).toBe(false);
        expect(mergeAncestor?.canSquashIntoAncestor).toBe(true);

        const f2Ancestor = ancestors.find((a) => a.entry.commit_id === ids.f2.commitId);
        expect(f2Ancestor?.canSquash).toBe(true);
        expect(f2Ancestor?.canSquashIntoAncestor).toBe(false);
    });

    test('does not grant canSquashIntoAncestor to sibling merge parents with only immutable parents (#668)', async () => {
        const ids = await buildGraph(testRepo, [
            { label: 'main', description: 'immutable main', files: { 'main.txt': 'main\n' } },
            { label: 'a1', parents: ['main'], description: 'sibling A', files: { 'a.txt': 'a\n' } },
            { label: 'b1', parents: ['main'], description: 'sibling B', files: { 'b.txt': 'b\n' } },
            { label: 'wc', parents: ['a1', 'b1'], description: 'merge wc', isCurrentWorkingCopy: true },
        ]);
        testRepo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.main.commitId}")`);

        await scmModel.updateSnapshot({ reason: 'sibling isolation' });
        const snapshot = scmModel.snapshot;
        expect(snapshot?.parentMutable).toBe(false);
        expect(snapshot?.canSquashIntoAncestor).toBe(true);

        const a1 = snapshot?.ancestors.find((a) => a.entry.commit_id === ids.a1.commitId);
        const b1 = snapshot?.ancestors.find((a) => a.entry.commit_id === ids.b1.commitId);
        expect(a1?.canSquash).toBe(false);
        expect(a1?.canSquashIntoAncestor).toBe(false);
        expect(b1?.canSquash).toBe(false);
        expect(b1?.canSquashIntoAncestor).toBe(false);
    });

    test('enforces maxMutableAncestors strictly without cutting off sibling merge parent (#668)', async () => {
        const commitDefs: CommitDefinition[] = [
            { label: 'main', description: 'main', files: { 'main.txt': 'main\n' } },
        ];
        let prev = 'main';
        for (let i = 1; i <= 8; i++) {
            const label = `p1_${i}`;
            commitDefs.push({ label, parents: [prev], description: label, files: { [`${label}.txt`]: `${i}\n` } });
            prev = label;
        }
        commitDefs.push({ label: 'p2', parents: ['main'], description: 'short sibling', files: { 'p2.txt': 'p2\n' } });
        commitDefs.push({
            label: 'wc',
            parents: ['p1_8', 'p2'],
            description: 'merge wc',
            isCurrentWorkingCopy: true,
        });

        const ids = await buildGraph(testRepo, commitDefs);
        testRepo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.main.commitId}")`);

        host.config.set('maxMutableAncestors', 5);
        await scmModel.updateSnapshot({ reason: 'max 5' });
        expect(scmModel.snapshot?.ancestors).toHaveLength(5);
        expect(scmModel.snapshot?.ancestors.map((a) => a.entry.commit_id)).toContain(ids.p2.commitId);

        host.config.set('maxMutableAncestors', 1);
        await scmModel.updateSnapshot({ reason: 'max 1' });
        expect(scmModel.snapshot?.ancestors).toHaveLength(1);
        expect(scmModel.snapshot?.ancestors[0].entry.commit_id).toBe(ids.p1_8.commitId);

        host.config.set('maxMutableAncestors', 0);
        await scmModel.updateSnapshot({ reason: 'max 0' });
        expect(scmModel.snapshot?.ancestors).toHaveLength(0);
        expect(scmModel.snapshot?.canSquashIntoAncestor).toBe(false);

        for (const invalidValue of [-5, Number.NaN, Number.POSITIVE_INFINITY, 1e100]) {
            host.config.set('maxMutableAncestors', invalidValue);
            await scmModel.updateSnapshot({ reason: `invalid ${invalidValue}` });
            expect(scmModel.snapshot).toBeDefined();
        }
        host.config.set('maxMutableAncestors', 2.7);
        await scmModel.updateSnapshot({ reason: 'fractional 2.7' });
        expect(scmModel.snapshot?.ancestors).toHaveLength(2);
    });

    test('computes canSquashIntoAncestor accurately on boundary single-parent ancestor and recovers past -n limit (#668)', async () => {
        // 1. Boundary single-parent ancestor at depth == maxMutableAncestors (1)
        const linearIds = await buildGraph(testRepo, [
            { label: 'main', description: 'immutable main', files: { 'main.txt': 'main\n' } },
            { label: 'g', parents: ['main'], description: 'G', files: { 'g.txt': 'g\n' } },
            { label: 'p', parents: ['g'], description: 'P', files: { 'p.txt': 'p\n' } },
            { label: 'c', parents: ['p'], description: 'C', files: { 'c.txt': 'c\n' } },
            { label: 'wc', parents: ['c'], description: 'wc', isCurrentWorkingCopy: true },
        ]);
        testRepo.config('revset-aliases."immutable_heads()"', `commit_id("${linearIds.main.commitId}")`);

        host.config.set('maxMutableAncestors', 1);
        await scmModel.updateSnapshot({ reason: 'boundary depth 1' });
        expect(scmModel.snapshot?.ancestors).toHaveLength(1);
        expect(scmModel.snapshot?.ancestors[0].entry.commit_id).toBe(linearIds.c.commitId);
        expect(scmModel.snapshot?.ancestors[0].canSquashIntoAncestor).toBe(true);

        host.config.set('maxMutableAncestors', 0);
        await scmModel.updateSnapshot({ reason: 'linear max 0' });
        expect(scmModel.snapshot?.ancestors).toHaveLength(0);
        expect(scmModel.snapshot?.canSquashIntoAncestor).toBe(false);
    });

    test('recovers truncated depth-1 merge sibling past heuristic -n limit (#668)', async () => {
        // Branchy DAG exceeding default heuristic limit (50) under p1 still retains depth-1 sibling p2
        const deepDefs: CommitDefinition[] = [
            { label: 'rootMain', parents: ['root()'], description: 'rootMain', files: { 'rootMain.txt': 'r\n' } },
        ];
        let prev = 'rootMain';
        for (let i = 1; i <= 10; i++) {
            const label = `trunk_${i}`;
            deepDefs.push({ label, parents: [prev], description: label, files: { [`${label}.txt`]: `${i}\n` } });
            prev = label;
        }
        // Attach 55 mutable side-branch commits off trunk_10 so reverse-topological -n 50 is saturated by p1
        const sideTips: string[] = [];
        for (let i = 1; i <= 55; i++) {
            const label = `side_${i}`;
            deepDefs.push({ label, parents: ['trunk_10'], description: label, files: { [`${label}.txt`]: `${i}\n` } });
            sideTips.push(label);
        }
        deepDefs.push({ label: 'p1', parents: sideTips, description: 'fat merge p1', files: { 'p1.txt': 'p1\n' } });
        deepDefs.push({
            label: 'p2',
            parents: ['rootMain'],
            description: 'old sibling p2',
            files: { 'p2.txt': 'p2\n' },
        });
        deepDefs.push({ label: 'mergeWc', parents: ['p1', 'p2'], description: 'wc', isCurrentWorkingCopy: true });

        const wideIds = await buildGraph(testRepo, deepDefs);
        testRepo.config('revset-aliases."immutable_heads()"', `commit_id("${wideIds.rootMain.commitId}")`);

        host.config.set('maxMutableAncestors', 10);
        await scmModel.updateSnapshot({ reason: 'wide fallback past limit' });
        const wideAncestors = scmModel.snapshot?.ancestors ?? [];
        expect(wideAncestors).toHaveLength(10);
        expect(wideAncestors.map((a) => a.entry.commit_id)).toContain(wideIds.p1.commitId);
        expect(wideAncestors.map((a) => a.entry.commit_id)).toContain(wideIds.p2.commitId);
    });

    test('collapses clean updateSnapshot to 2 jj calls and fetches conflicts only when conflicted (#700)', async () => {
        const jjArgs: string[][] = [];
        class RecordingProcess extends NodeHostProcess {
            override async execFile(
                file: string,
                args: readonly string[],
                options?: ProcessExecOptions,
            ): Promise<ProcessResult> {
                if (file === 'jj') {
                    jjArgs.push([...args]);
                }
                return super.execFile(file, args, options);
            }
        }

        const localRepo = new TestRepo();
        const localHost = new FakeHostEnvironment(new NodeHostSystem({ process: new RecordingProcess() }));
        let localManager: JjRepositoryManager | undefined;
        let localModel: ScmModel | undefined;

        try {
            localRepo.init();
            await buildGraph(localRepo, [
                { label: 'base', description: 'base', files: { 'a.txt': 'base\n' } },
                {
                    label: 'wc',
                    parents: ['base'],
                    description: 'wc',
                    files: { 'a.txt': 'v1\n' },
                    isCurrentWorkingCopy: true,
                },
            ]);
            localHost.workspace.addFolder(Uri.file(localRepo.path));
            const channel = createMockLogOutputChannel({ appendLine: () => {} });
            localManager = new JjRepositoryManager(new CodeForgeRegistry(), channel, localHost);
            const repo = await localManager.maybeRegisterRepositoryContainingUri(Uri.file(localRepo.path));
            if (!repo) {
                throw new Error('Failed to register local repo');
            }
            await repo.watcher.dispose();
            await repo.activeRefresh;

            localModel = new ScmModel(repo, channel);
            jjArgs.length = 0;
            await localModel.updateSnapshot({ reason: 'clean snapshot' });

            // bulkLog + hasChildren (skips separate getLog('@') and getConflictedFiles())
            expect(jjArgs).toHaveLength(2);
            expect(jjArgs.some((args) => args.includes('resolve'))).toBe(false);
            expect(jjArgs.some((args) => args.includes('-n') && args.includes('1'))).toBe(true);

            const model = localModel;
            const waitForStatus = (): Promise<void> =>
                new Promise<void>((resolve) => {
                    const sub = model.onDidChangeStatus(() => {
                        sub.dispose();
                        resolve();
                    });
                });

            // maxMutableAncestors = 0 auto-refreshes via config listener using getLog('@') + hasChildren
            jjArgs.length = 0;
            const zeroDone = waitForStatus();
            localHost.config.set('maxMutableAncestors', 0);
            await zeroDone;
            expect(jjArgs).toHaveLength(2);
            expect(jjArgs.some((args) => args.includes('resolve'))).toBe(false);

            // Conflicted working copy triggers getConflictedFiles()
            const restoreDone = waitForStatus();
            localHost.config.set('maxMutableAncestors', 10);
            await restoreDone;
            await buildGraph(localRepo, [
                { label: 'cBase', description: 'cBase', files: { 'c.txt': 'line\n' } },
                { label: 'left', parents: ['cBase'], description: 'left', files: { 'c.txt': 'left\n' } },
                { label: 'right', parents: ['cBase'], description: 'right', files: { 'c.txt': 'right\n' } },
                {
                    label: 'conflictWc',
                    parents: ['left', 'right'],
                    description: 'conflict',
                    isCurrentWorkingCopy: true,
                },
            ]);
            jjArgs.length = 0;
            await localModel.updateSnapshot({ reason: 'conflicted snapshot' });
            expect(jjArgs.some((args) => args.includes('resolve') && args.includes('--list'))).toBe(true);
            expect(localModel.snapshot?.conflictedPaths).toEqual(['c.txt']);
        } finally {
            localModel?.dispose();
            await localManager?.dispose();
            await localRepo.dispose();
        }
    });

    test('supports custom scm.ancestorsRevset including read-only immutable ancestors (#596)', async () => {
        const ids = await buildGraph(testRepo, [
            { label: 'rootMain', parents: ['root()'], description: 'rootMain', files: { 'r.txt': 'r\n' } },
            { label: 'trunk1', parents: ['rootMain'], description: 'trunk1', files: { 't1.txt': '1\n' } },
            { label: 'trunk2', parents: ['trunk1'], description: 'trunk2', files: { 't2.txt': '2\n' } },
            { label: 'other', parents: ['trunk1'], description: 'other', files: { 'o.txt': 'o\n' } },
            { label: 'feature1', parents: ['trunk2'], description: 'feature1', files: { 'f1.txt': 'f1\n' } },
            { label: 'wc', parents: ['feature1'], description: 'wc', isCurrentWorkingCopy: true },
        ]);
        testRepo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.trunk2.commitId}")`);

        host.config.set('scm.ancestorsRevset', `fork_point(@ | commit_id("${ids.other.commitId}"))::@`);
        await scmModel.updateSnapshot({ reason: 'custom immutable revset' });

        const ancestors = scmModel.snapshot?.ancestors ?? [];
        expect(ancestors.map((a) => a.entry.commit_id)).toEqual([
            ids.feature1.commitId,
            ids.trunk2.commitId,
            ids.trunk1.commitId,
        ]);
        expect(ancestors.map((a) => a.prefix)).toEqual(['@-1', '@-2', '@-3']);

        const [feature1, trunk2, trunk1] = ancestors;
        expect(feature1.isMutable).toBe(true);
        expect(feature1.contextValue).toContain(ScmContextValue.GroupAllowEdit);

        for (const imm of [trunk2, trunk1]) {
            expect(imm.isMutable).toBe(false);
            expect(imm.canSquash).toBe(false);
            expect(imm.canSquashIntoAncestor).toBe(false);
            expect(imm.contextValue).toContain(ScmContextValue.GroupAllowShowMultiFileDiff);
            expect(imm.contextValue).toContain(ScmContextValue.GroupAllowShowDetails);
            expect(imm.contextValue).not.toContain(ScmContextValue.GroupAllowEdit);
            expect(imm.contextValue).not.toContain(ScmContextValue.GroupAllowSquash);
        }
    });

    test('resolves scm.ancestorsRevset = "revsets.log" intersected with ancestors(@) and excludes cutoff (#733)', async () => {
        const ids = await buildGraph(testRepo, [
            { label: 'main', description: 'main', files: { 'm.txt': 'm\n' } },
            { label: 'a1', parents: ['main'], description: 'a1', files: { 'a1.txt': '1\n' } },
            { label: 'a2', parents: ['a1'], description: 'a2', files: { 'a2.txt': '2\n' } },
            { label: 'sib', parents: ['main'], description: 'sib', files: { 'sib.txt': 's\n' } },
            { label: 'wc', parents: ['a2'], description: 'wc', isCurrentWorkingCopy: true },
        ]);
        testRepo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.main.commitId}")`);

        // Default unset revsets.log (e.g. builtin_log()) works cleanly with ancestors(@)
        host.config.set('scm.ancestorsRevset', 'revsets.log');
        await scmModel.updateSnapshot({ reason: 'default revsets.log mode' });
        expect(scmModel.snapshot?.ancestors.map((a) => a.entry.commit_id)).toEqual([
            ids.a2.commitId,
            ids.a1.commitId,
            ids.main.commitId,
        ]);

        // Explicit revsets.log filters out sibling branch outside ancestors(@)
        testRepo.config(
            'revsets.log',
            `commit_id("${ids.a1.commitId}") | commit_id("${ids.a2.commitId}") | commit_id("${ids.sib.commitId}")`,
        );
        scmModel.jj.clearConfigCache();
        await scmModel.updateSnapshot({ reason: 'revsets.log mode' });
        expect(scmModel.snapshot?.ancestors.map((a) => a.entry.commit_id)).toEqual([ids.a2.commitId, ids.a1.commitId]);
        expect(scmModel.snapshot?.ancestors.map((a) => a.prefix)).toEqual(['@-1', '@-2']);

        // Range cutoff (megamerge..@ style) excludes the base commit itself
        host.config.set('scm.ancestorsRevset', `commit_id("${ids.a1.commitId}")..@`);
        await scmModel.updateSnapshot({ reason: 'range cutoff' });
        expect(scmModel.snapshot?.ancestors.map((a) => a.entry.commit_id)).toEqual([ids.a2.commitId]);
    });

    test('handles multi-hop gapped custom revsets without bogus @-N prefixes and preserves capability checks', async () => {
        const ids = await buildGraph(testRepo, [
            { label: 'main', description: 'main', files: { 'm.txt': 'm\n' } },
            { label: 'g4', parents: ['main'], description: '', files: { 'g4.txt': '4\n' } },
            { label: 'g3', parents: ['g4'], description: 'g3', files: { 'g3.txt': '3\n' } },
            { label: 'g2', parents: ['g3'], description: 'g2', files: { 'g2.txt': '2\n' } },
            { label: 'g1', parents: ['g2'], description: 'g1', files: { 'g1.txt': '1\n' } },
            { label: 'wc', parents: ['g1'], description: 'wc', isCurrentWorkingCopy: true },
        ]);
        testRepo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.main.commitId}")`);

        host.config.set('scm.ancestorsRevset', `commit_id("${ids.g1.commitId}") | commit_id("${ids.g4.commitId}")`);
        await scmModel.updateSnapshot({ reason: 'gapped revset' });

        const ancestors = scmModel.snapshot?.ancestors ?? [];
        expect(ancestors).toHaveLength(2);
        expect(ancestors[0].entry.commit_id).toBe(ids.g1.commitId);
        expect(ancestors[0].prefix).toBe('@-1');
        expect(ancestors[0].label).toMatch(/^@-1: .+ - g1$/);
        // g1 still sees >= 2 mutable ancestors across the 2-commit gap (g2, g3 elided)
        expect(ancestors[0].canSquashIntoAncestor).toBe(true);

        expect(ancestors[1].entry.commit_id).toBe(ids.g4.commitId);
        expect(ancestors[1].prefix).toBe('');
        expect(ancestors[1].label).not.toMatch(/^[:@]/);
        expect(ancestors[1].label).toMatch(/^[a-z0-9]+ - \(no description\)$/);

        // Working copy still sees two reachable mutable ancestors even though g2 and g3 are elided
        expect(scmModel.snapshot?.canSquashIntoAncestor).toBe(true);
    });

    test('falls back to working copy only when custom scm.ancestorsRevset is invalid', async () => {
        const warnings: string[] = [];
        const warnChannel = createMockLogOutputChannel({
            appendLine: () => {},
            warn: (msg) => {
                warnings.push(msg);
            },
        });
        const localModel = new ScmModel(scmModel.repo, warnChannel);
        try {
            await buildGraph(testRepo, [
                { label: 'base', description: 'base', files: { 'base.txt': 'base\n' } },
                {
                    label: 'wc',
                    parents: ['base'],
                    description: 'working copy msg',
                    files: { 'keep.txt': 'keep\n' },
                    isCurrentWorkingCopy: true,
                },
            ]);

            for (const invalidRevset of ['(((', 'nonexistent_symbol_xyz']) {
                warnings.length = 0;
                host.config.set('scm.ancestorsRevset', invalidRevset);
                await localModel.updateSnapshot({ reason: `invalid ${invalidRevset}` });

                expect(warnings.some((w) => w.includes(invalidRevset))).toBe(true);
                expect(localModel.snapshot?.currentEntry).toBeDefined();
                expect(localModel.snapshot?.workingCopyChanges.some((c) => c.path === 'keep.txt')).toBe(true);
                expect(localModel.snapshot?.workingCopyLabel).toContain('working copy msg');
                expect(localModel.snapshot?.parentMutable).toBe(true);
                expect(localModel.snapshot?.ancestors).toEqual([]);
            }

            // Invalid configured revsets.log logs both 'revsets.log' and the resolved expression
            warnings.length = 0;
            testRepo.config('revsets.log', 'invalid_revsets_log_symbol');
            localModel.jj.clearConfigCache();
            host.config.set('scm.ancestorsRevset', 'revsets.log');
            await localModel.updateSnapshot({ reason: 'invalid revsets.log' });
            expect(warnings.some((w) => w.includes('revsets.log') && w.includes('invalid_revsets_log_symbol'))).toBe(
                true,
            );
            expect(localModel.snapshot?.ancestors).toEqual([]);
            expect(localModel.snapshot?.workingCopyChanges.some((c) => c.path === 'keep.txt')).toBe(true);
        } finally {
            localModel.dispose();
        }
    });

    test('caps custom scm.ancestorsRevset by maxMutableAncestors and returns empty at 0', async () => {
        const defs: CommitDefinition[] = [{ label: 'main', description: 'main', files: { 'main.txt': 'm\n' } }];
        let prev = 'main';
        for (let i = 1; i <= 5; i++) {
            const label = `c${i}`;
            defs.push({ label, parents: [prev], description: label, files: { [`${label}.txt`]: `${i}\n` } });
            prev = label;
        }
        defs.push({ label: 'wc', parents: ['c5'], description: 'wc', isCurrentWorkingCopy: true });
        await buildGraph(testRepo, defs);

        host.config.set('scm.ancestorsRevset', 'ancestors(@)');
        host.config.set('maxMutableAncestors', 2);
        await scmModel.updateSnapshot({ reason: 'capped custom revset' });
        expect(scmModel.snapshot?.ancestors).toHaveLength(2);

        host.config.set('maxMutableAncestors', 0);
        await scmModel.updateSnapshot({ reason: 'zero cap custom revset' });
        expect(scmModel.snapshot?.ancestors).toEqual([]);
        expect(scmModel.snapshot?.canSquashIntoAncestor).toBe(false);
    });

    test('auto-refreshes on relevant config changes with value guarding and listener cleanup', async () => {
        const ids = await buildGraph(testRepo, [
            { label: 'base', description: 'base', files: { 'base.txt': 'base\n' } },
            { label: 'c1', parents: ['base'], description: 'c1', files: { 'c1.txt': '1\n' } },
            { label: 'c2', parents: ['c1'], description: 'c2', files: { 'c2.txt': '2\n' } },
            { label: 'wc', parents: ['c2'], description: 'wc', isCurrentWorkingCopy: true },
        ]);

        const snapshots: ScmSnapshot[] = [];
        scmModel.onDidChangeSnapshot((s) => {
            snapshots.push(s);
        });

        const waitForSnapshot = (): Promise<ScmSnapshot> =>
            new Promise<ScmSnapshot>((resolve) => {
                const sub = scmModel.onDidChangeSnapshot((s) => {
                    sub.dispose();
                    resolve(s);
                });
            });

        await scmModel.updateSnapshot({ reason: 'baseline' });
        expect(snapshots).toHaveLength(1);
        const baselineAncestorIds = snapshots[0].ancestors.map((a) => a.entry.commit_id);
        expect(baselineAncestorIds.length).toBeGreaterThanOrEqual(3);

        const updateSpy = vi.spyOn(scmModel, 'updateSnapshot');

        // No-op / whitespace-only / unrelated config writes must not invoke updateSnapshot
        host.config.set('maxMutableAncestors', 10);
        host.config.set('scm.ancestorsRevset', '   ');
        host.config.set('logTheme', 'nord');
        expect(updateSpy).not.toHaveBeenCalled();

        // minChangeIdLength change triggers refresh and updates labels
        const minLenPromise = waitForSnapshot();
        host.config.set('minChangeIdLength', 8);
        const minLenSnap = await minLenPromise;
        expect(minLenSnap.reason).toBe('scm-config-change');
        expect(minLenSnap.workingCopyLabel).toMatch(/Working Copy: [a-z0-9]{8,} - wc/);

        // maxMutableAncestors change triggers refresh
        const maxPromise = waitForSnapshot();
        host.config.set('maxMutableAncestors', 1);
        const maxSnap = await maxPromise;
        expect(maxSnap.ancestors).toHaveLength(1);

        // Restore maxMutableAncestors before testing scm.ancestorsRevset filtering
        const restoreMaxPromise = waitForSnapshot();
        host.config.set('maxMutableAncestors', 10);
        const restoreMaxSnap = await restoreMaxPromise;
        expect(restoreMaxSnap.ancestors.map((a) => a.entry.commit_id)).toEqual(baselineAncestorIds);

        // scm.ancestorsRevset change triggers refresh and alters displayed ancestors
        const revsetPromise = waitForSnapshot();
        host.config.set('scm.ancestorsRevset', `commit_id("${ids.c2.commitId}")`);
        const revsetSnap = await revsetPromise;
        expect(revsetSnap.reason).toBe('scm-config-change');
        expect(revsetSnap.ancestors.map((a) => a.entry.commit_id)).toEqual([ids.c2.commitId]);

        // Clearing scm.ancestorsRevset restores default mutable ancestors
        const clearRevsetPromise = waitForSnapshot();
        host.config.set('scm.ancestorsRevset', '');
        const clearRevsetSnap = await clearRevsetPromise;
        expect(clearRevsetSnap.reason).toBe('scm-config-change');
        expect(clearRevsetSnap.ancestors.map((a) => a.entry.commit_id)).toEqual(baselineAncestorIds);

        // setRepository rebinds listener cleanly to the new repo host
        const secondRepo = new TestRepo();
        const secondHost = new FakeHostEnvironment();
        let secondManager: JjRepositoryManager | undefined;
        try {
            secondRepo.init();
            await buildGraph(secondRepo, [
                { label: 'sBase', description: 'sBase', files: { 's.txt': 's\n' } },
                { label: 'sWc', parents: ['sBase'], description: 'sWc', isCurrentWorkingCopy: true },
            ]);
            secondHost.workspace.addFolder(Uri.file(secondRepo.path));
            secondManager = new JjRepositoryManager(
                new CodeForgeRegistry(),
                createMockLogOutputChannel({ appendLine: () => {} }),
                secondHost,
            );
            const repo2 = await secondManager.maybeRegisterRepositoryContainingUri(Uri.file(secondRepo.path));
            if (!repo2) {
                throw new Error('Failed to register second repo');
            }
            await repo2.watcher.dispose();
            await repo2.activeRefresh;

            const repo2Promise = waitForSnapshot();
            scmModel.setRepository(repo2);
            await repo2Promise;

            updateSpy.mockClear();
            host.config.set('maxMutableAncestors', 5);
            expect(updateSpy).not.toHaveBeenCalled();

            const secondConfigPromise = waitForSnapshot();
            secondHost.config.set('maxMutableAncestors', 0);
            const secondConfigSnap = await secondConfigPromise;
            expect(secondConfigSnap.ancestors).toEqual([]);

            // Dispose detaches the config listener
            updateSpy.mockClear();
            scmModel.dispose();
            secondHost.config.set('maxMutableAncestors', 3);
            expect(updateSpy).not.toHaveBeenCalled();
        } finally {
            await secondManager?.dispose();
            await secondRepo.dispose();
        }
    });
});
