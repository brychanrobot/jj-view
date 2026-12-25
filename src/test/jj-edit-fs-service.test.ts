/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeForgeRegistry } from '../core/code-forge-registry';
import { buildRevisionCommitIdMap, JjEditFsService } from '../core/jj-edit-fs-service';
import { JjRepositoryManager } from '../core/jj-repository-manager';
import type { ScmSnapshot } from '../core/scm-model';
import { Uri } from '../core/uri-utils';
import { FakeHostEnvironment } from './fake-host-environment';
import { buildGraph, TestRepo } from './test-repo';
import { createMock, createMockLogOutputChannel } from './test-utils';

describe('JjEditFsService Unit Tests', () => {
    let repo: TestRepo;
    let repoManager: JjRepositoryManager;
    let service: JjEditFsService;

    beforeEach(async () => {
        repo = new TestRepo();
        repo.init();

        const codeForgeRegistry = new CodeForgeRegistry();
        const outputChannel = createMockLogOutputChannel({
            appendLine: () => {},
        });
        const host = new FakeHostEnvironment();
        host.workspace.addFolder(Uri.file(repo.path));

        repoManager = new JjRepositoryManager(codeForgeRegistry, outputChannel, host);

        await repoManager.maybeRegisterRepositoryContainingUri(Uri.file(repo.path));

        service = new JjEditFsService(repoManager);
    });

    afterEach(async () => {
        await repoManager.dispose();
        await repo.dispose();
    });

    it('reads file from historical revision', async () => {
        const nodes = await buildGraph(repo, [
            { label: 'initial', description: 'initial', files: { 'file.txt': 'hello from initial' } },
        ]);

        const uri = Uri.from({
            scheme: 'jj-edit',
            path: '/file.txt',
            fragment: `root=${encodeURIComponent(repo.path)}&revision=${nodes.initial.changeId}`,
        });

        const content = await service.readFile(uri);
        expect(Buffer.from(content).toString('utf8')).toBe('hello from initial');
    });

    it('writes file changes into revision atomically', async () => {
        const nodes = await buildGraph(repo, [
            { label: 'initial', description: 'initial', files: { 'file.txt': 'original' } },
        ]);

        const uri = Uri.from({
            scheme: 'jj-edit',
            path: '/file.txt',
            fragment: `root=${encodeURIComponent(repo.path)}&revision=${nodes.initial.changeId}`,
        });

        await service.writeFile(uri, Buffer.from('modified content\n', 'utf8'));

        const updated = await service.readFile(uri);
        expect(Buffer.from(updated).toString('utf8')).toBe('modified content\n');
    });

    it('advances stat mtime when invalidateCache is called', () => {
        const uri = Uri.from({
            scheme: 'jj-edit',
            path: '/file.txt',
            fragment: `root=${encodeURIComponent(repo.path)}&revision=@`,
        });

        const statBefore = service.stat(uri);
        expect(statBefore.mtime).toBeGreaterThan(1700000000000 - 1);

        service.invalidateCache();
        const statAfter = service.stat(uri);
        expect(statAfter.mtime).toBe(statBefore.mtime + 1);
    });

    it('preserves binary bytes, clones caller buffers, and reports real stat size', async () => {
        const nodes = await buildGraph(repo, [
            { label: 'initial', description: 'initial', files: { 'bin.dat': 'placeholder' } },
        ]);
        const uri = Uri.from({
            scheme: 'jj-edit',
            path: '/bin.dat',
            fragment: `root=${encodeURIComponent(repo.path)}&revision=${nodes.initial.changeId}`,
        });

        const callerBuf = new Uint8Array([0xff, 0xfe, 0x00, 0x1a, 0x80, 0xc0, 0x55]);
        const expected = callerBuf.slice();
        const writePromise = service.writeFile(uri, callerBuf);
        // Mutating callerBuf after writeFile must not corrupt queued bytes.
        callerBuf.fill(0x00);

        const pendingStat = service.stat(uri);
        expect(pendingStat.size).toBe(expected.byteLength);

        await writePromise;

        const readBack = await service.readFile(uri);
        expect(Buffer.from(readBack)).toEqual(Buffer.from(expected));
        expect(service.stat(uri).size).toBe(expected.byteLength);
    });

    it('suppresses invalidateCache mtime bump and event while a write is pending', async () => {
        const nodes = await buildGraph(repo, [
            { label: 'initial', description: 'initial', files: { 'file.txt': 'original' } },
        ]);
        const uri = Uri.from({
            scheme: 'jj-edit',
            path: '/file.txt',
            fragment: `root=${encodeURIComponent(repo.path)}&revision=${nodes.initial.changeId}`,
        });
        await service.readFile(uri);

        const fired: Uri[][] = [];
        service.onDidChangeFile((uris) => fired.push(uris));

        const writePromise = service.writeFile(uri, new TextEncoder().encode('new text'));
        const mtimeWhilePending = service.stat(uri).mtime;

        const invalidated = service.invalidateCache({ repoRoot: repo.path });
        expect(invalidated.map((u) => u.toString())).not.toContain(uri.toString());
        expect(service.stat(uri).mtime).toBe(mtimeWhilePending);
        expect(fired).toHaveLength(0);

        await writePromise;
        expect(service.stat(uri).mtime).toBeGreaterThan(mtimeWhilePending);
    });

    it('suppresses matching self-written commit_id invalidation until commit changes externally', async () => {
        const nodes = await buildGraph(repo, [
            { label: 'initial', description: 'initial', files: { 'file.txt': 'original' } },
        ]);
        const uri = Uri.from({
            scheme: 'jj-edit',
            path: '/file.txt',
            fragment: `root=${encodeURIComponent(repo.path)}&revision=${nodes.initial.changeId}`,
        });

        const fired: Uri[][] = [];
        service.onDidChangeFile((uris) => fired.push(uris));

        await service.readFile(uri);
        await service.writeFile(uri, new TextEncoder().encode('self-written'));
        const afterSelfWriteCommitId = repo.getCommitId(nodes.initial.changeId);
        const selfWriteMtime = service.stat(uri).mtime;
        fired.length = 0;

        // Matching commit_id must suppress redundant invalidation.
        const suppressed = service.invalidateCache({
            repoRoot: repo.path,
            revisionCommitIds: new Map([[nodes.initial.changeId, afterSelfWriteCommitId]]),
        });
        expect(suppressed).toEqual([]);
        expect(service.stat(uri).mtime).toBe(selfWriteMtime);
        expect(fired).toHaveLength(0);

        // Once commit_id changes externally, invalidation must advance mtime and fire.
        const notified = service.invalidateCache({
            repoRoot: repo.path,
            revisionCommitIds: new Map([[nodes.initial.changeId, '0'.repeat(40)]]),
        });
        expect(notified.map((u) => u.toString())).toContain(uri.toString());
        expect(service.stat(uri).mtime).toBeGreaterThan(selfWriteMtime);
        expect(fired).toHaveLength(1);
    });

    it('resolves writeFile before invoking onDidWrite callback', async () => {
        const nodes = await buildGraph(repo, [
            { label: 'initial', description: 'initial', files: { 'file.txt': 'original' } },
        ]);
        const uri = Uri.from({
            scheme: 'jj-edit',
            path: '/file.txt',
            fragment: `root=${encodeURIComponent(repo.path)}&revision=${nodes.initial.changeId}`,
        });

        let writeSettledBeforeOnDidWrite = false;
        let sawDidWrite = false;
        let resolveHandled = false;
        const postCommitIdBefore = repo.getCommitId(nodes.initial.changeId);
        const mtimeBefore = service.stat(uri).mtime;
        let postCommitIdAfter = '';

        service.onDidWrite = () => {
            sawDidWrite = true;
            writeSettledBeforeOnDidWrite = !resolveHandled;
            postCommitIdAfter = repo.getCommitId(nodes.initial.changeId);
            service.invalidateCache({
                repoRoot: repo.path,
                revisionCommitIds: new Map([[nodes.initial.changeId, postCommitIdAfter]]),
            });
        };
        const writePromise = service.writeFile(uri, new TextEncoder().encode('ordered-2')).then(() => {
            resolveHandled = true;
        });
        await writePromise;
        expect(postCommitIdAfter).not.toBe(postCommitIdBefore);
        expect(sawDidWrite).toBe(true);
        // Microtask `.then` runs after synchronous `w.resolve()` + `onDidWrite`, while
        // the self-write invalidation inside `onDidWrite` must not double-bump mtime.
        expect(writeSettledBeforeOnDidWrite).toBe(true);
        expect(service.stat(uri).mtime).toBe(mtimeBefore + 1);
    });

    it('reverts optimistic stat size when writeFile fails', async () => {
        const nodes = await buildGraph(repo, [{ label: 'base', description: 'base', files: { 'file.txt': 'abcd' } }]);
        const uri = Uri.from({
            scheme: 'jj-edit',
            path: '/file.txt',
            fragment: `root=${encodeURIComponent(repo.path)}&revision=${nodes.base.changeId}`,
        });
        await service.readFile(uri);
        expect(service.stat(uri).size).toBe(4);

        const badUri = Uri.from({
            scheme: 'jj-edit',
            path: '/file.txt',
            fragment: `root=${encodeURIComponent(repo.path)}&revision=nonexistent_rev_xyz`,
        });
        const writePromise = service.writeFile(badUri, new TextEncoder().encode('123456789'));
        expect(service.stat(badUri).size).toBe(9);
        await expect(writePromise).rejects.toThrow();
        expect(service.stat(badUri).size).toBe(0);
    });

    it('buildRevisionCommitIdMap omits divergent change_ids and missing commit_ids', () => {
        const empty = createMock<ScmSnapshot>({ currentEntry: undefined, ancestors: [] });
        expect(buildRevisionCommitIdMap(empty).size).toBe(0);

        const divergent = createMock<ScmSnapshot>({
            currentEntry: createMock<NonNullable<ScmSnapshot['currentEntry']>>({
                change_id: 'chgA',
                commit_id: 'commit1',
            }),
            ancestors: [
                createMock<ScmSnapshot['ancestors'][number]>({
                    entry: createMock<ScmSnapshot['ancestors'][number]['entry']>({
                        change_id: 'chgA',
                        commit_id: 'commit2',
                    }),
                }),
                createMock<ScmSnapshot['ancestors'][number]>({
                    entry: createMock<ScmSnapshot['ancestors'][number]['entry']>({
                        change_id: 'chgB',
                        commit_id: 'commitB',
                    }),
                }),
                createMock<ScmSnapshot['ancestors'][number]>({
                    entry: createMock<ScmSnapshot['ancestors'][number]['entry']>({
                        change_id: 'chgC',
                        commit_id: '',
                    }),
                }),
            ],
        });
        const map = buildRevisionCommitIdMap(divergent);
        expect(map.get('@')).toBe('commit1');
        expect(map.has('chgA')).toBe(false);
        expect(map.get('chgB')).toBe('commitB');
        expect(map.has('chgC')).toBe(false);
    });
});
