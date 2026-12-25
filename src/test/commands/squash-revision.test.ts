/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    completeSquashRevisionCommand,
    getSquashStorageDir,
    isSquashInProgress,
    squashRevisionIntoAncestorCommand,
    squashRevisionIntoAncestorKeepMessageCommand,
    squashRevisionIntoParentCommand,
    squashRevisionIntoParentKeepMessageCommand,
} from '../../core/commands/squash-revision';
import type { JjRepository } from '../../core/jj-repository';
import { JjService, NO_OP_LOGGER } from '../../core/jj-service';
import { toFsComparisonKey } from '../../core/path-utils';
import { Uri } from '../../core/uri-utils';
import { FakeCommandContext } from '../fake-host-environment';
import { buildGraph, TestRepo } from '../test-repo';
import { createMock } from '../test-utils';

describe('squashRevisionIntoParentCommand', () => {
    let jj: JjService;
    let repo: TestRepo;
    let mockJjRepo: JjRepository;
    let ctx: FakeCommandContext;

    beforeEach(() => {
        repo = new TestRepo();
        repo.init();
        jj = new JjService(repo.path, NO_OP_LOGGER);

        mockJjRepo = createMock<JjRepository>({
            jj,
            rootUri: Uri.file(repo.path),
            refresh: vi.fn().mockResolvedValue(undefined),
        });

        ctx = new FakeCommandContext(mockJjRepo);
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    test('squashes all changes to parent (implicit)', async () => {
        const fileName = 'file.txt';

        await buildGraph(repo, [
            {
                label: 'root',
                files: { 'root.txt': 'root' },
            },
            {
                label: 'parent',
                parents: ['root'],
                description: 'parent',
                files: { [fileName]: 'parent content', 'other.txt': 'other original' },
            },
            {
                label: 'child',
                parents: ['parent'],
                description: '',
                files: { [fileName]: 'child content', 'other.txt': 'other modified' },
                isCurrentWorkingCopy: true,
            },
        ]);

        await squashRevisionIntoParentCommand(ctx, {});

        const parentContent = repo.getFileContent('@-', fileName);
        expect(parentContent).toBe('child content');

        const parentOther = repo.getFileContent('@-', 'other.txt');
        expect(parentOther).toBe('other modified');
    });

    test('handles multiple parents by prompting user', async () => {
        const fileName = 'p1_file.txt';

        const ids = await buildGraph(repo, [
            { label: 'p1', description: 'parent 1', files: { [fileName]: 'p1 content' } },
            { label: 'p2', description: 'parent 2', files: { 'p2_file.txt': 'p2 content' } },
            { parents: ['p1', 'p2'], description: '', files: { [fileName]: 'child modified' } },
        ]);

        const p1ChangeId = ids.p1.changeId;
        const p1CommitId = ids.p1.commitId;

        const parents = repo.getParents('@');
        expect(parents.length).toBe(2);
        expect(parents).toContain(p1ChangeId);

        ctx.host.ui.setNextQuickPickResponse({
            label: 'Parent 1',
            value: p1CommitId,
        });

        await squashRevisionIntoParentCommand(ctx, {});

        expect(ctx.host.ui.quickPickCalls[0].options?.matchOnDescription).toBe(true);
        expect(ctx.host.ui.quickPickCalls[0].items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    label: ids.p1.changeId.substring(0, 8),
                    description: ids.p1.commitId.substring(0, 8),
                    value: ids.p1.commitId,
                    changeId: ids.p1.changeId,
                }),
            ]),
        );

        const p1Content = repo.getFileContent(p1ChangeId, fileName);
        expect(p1Content).toBe('child modified');
    });

    test('triggers description editor when both have descriptions', async () => {
        const fileName = 'file.txt';
        await buildGraph(repo, [
            { label: 'parent', description: 'Parent Description', files: { [fileName]: 'parent content' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'Child Description',
                files: { [fileName]: 'child content' },
                isCurrentWorkingCopy: true,
            },
        ]);

        await squashRevisionIntoParentCommand(ctx, {});

        expect(ctx.host.nav.filesOpened.length).toBeGreaterThan(0);

        const storageDir = getSquashStorageDir(repo.path);
        const metaPath = path.join(storageDir, 'SQUASH_META.json');
        expect(fs.existsSync(metaPath)).toBe(true);
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        expect(meta.revision).toBe('@');
    });

    test('handles multiple parents for non-working copy revision', async () => {
        const fileName = 'p1_file.txt';
        const ids = await buildGraph(repo, [
            { label: 'p1', description: 'parent 1', files: { [fileName]: 'p1 content' } },
            { label: 'p2', description: 'parent 2', files: { 'p2_file.txt': 'p2 content' } },
            {
                label: 'child',
                parents: ['p1', 'p2'],
                description: 'Child Description',
                files: { [fileName]: 'child modified' },
            },
            { label: 'tip', parents: ['child'], isCurrentWorkingCopy: true },
        ]);

        const childChangeId = ids.child.changeId;
        const p2CommitId = ids.p2.commitId;

        ctx.host.ui.setNextQuickPickResponse({
            label: 'Parent 2',
            value: p2CommitId,
        });

        await squashRevisionIntoParentCommand(ctx, { revision: childChangeId });

        expect(ctx.host.nav.filesOpened.length).toBeGreaterThan(0);

        const storageDir = getSquashStorageDir(repo.path);
        const meta = JSON.parse(fs.readFileSync(path.join(storageDir, 'SQUASH_META.json'), 'utf-8'));
        expect(meta.revision).toBe(childChangeId);
        expect(meta.parentRev).toBe(p2CommitId);
    });

    test('uses child description when parent description is empty', async () => {
        const fileName = 'file.txt';
        await buildGraph(repo, [
            { label: 'parent', description: '', files: { [fileName]: 'parent content' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'Child Description',
                files: { [fileName]: 'child content' },
                isCurrentWorkingCopy: true,
            },
        ]);

        await squashRevisionIntoParentCommand(ctx, {});

        expect(ctx.host.nav.filesOpened).toHaveLength(0);

        const parentDesc = repo.getDescription('@-');
        expect(parentDesc).toBe('Child Description');
    });

    test('uses parent description when child description is empty', async () => {
        const fileName = 'file.txt';
        await buildGraph(repo, [
            { label: 'parent', description: 'Parent Description', files: { [fileName]: 'parent content' } },
            {
                label: 'child',
                parents: ['parent'],
                description: '',
                files: { [fileName]: 'child content' },
                isCurrentWorkingCopy: true,
            },
        ]);

        await squashRevisionIntoParentCommand(ctx, {});

        expect(ctx.host.nav.filesOpened).toHaveLength(0);

        const parentDesc = repo.getDescription('@-');
        expect(parentDesc).toBe('Parent Description');
    });

    test('squashes into empty parent (preserves child desc)', async () => {
        const ids = await buildGraph(repo, [
            { label: 'p1', description: '', files: { 'p1.txt': 'p1' } },
            { label: 'p2', description: 'Parent 2', files: { 'p2.txt': 'p2' } },
            {
                label: 'child',
                parents: ['p1', 'p2'],
                description: 'Child Description',
                files: { 'child.txt': 'child' },
                isCurrentWorkingCopy: true,
            },
        ]);

        ctx.host.ui.setNextQuickPickResponse({
            label: 'Parent 1',
            value: ids.p1.commitId,
        });

        await squashRevisionIntoParentCommand(ctx, {});
        expect(ctx.host.nav.filesOpened).toHaveLength(0);
        expect(repo.getDescription(ids.p1.changeId)).toBe('Child Description');
    });

    test('squashes into non-empty parent (triggers editor)', async () => {
        const ids = await buildGraph(repo, [
            { label: 'p1', description: '', files: { 'p1.txt': 'p1' } },
            { label: 'p2', description: 'Parent 2', files: { 'p2.txt': 'p2' } },
            {
                label: 'child',
                parents: ['p1', 'p2'],
                description: 'Child Description',
                files: { 'child.txt': 'child' },
                isCurrentWorkingCopy: true,
            },
        ]);

        ctx.host.ui.setNextQuickPickResponse({
            label: 'Parent 2',
            value: ids.p2.commitId,
        });

        await squashRevisionIntoParentCommand(ctx, {});
        expect(ctx.host.nav.filesOpened.length).toBeGreaterThan(0);
    });

    test('squashRevisionIntoParentCommand for non-working copy with no descriptions', async () => {
        const ids = await buildGraph(repo, [
            { label: 'p', description: '', files: { 'f.txt': 'p' } },
            { label: 'child', parents: ['p'], description: '', files: { 'f.txt': 'child' } },
            { label: 'wc', parents: ['child'], isCurrentWorkingCopy: true },
        ]);

        await squashRevisionIntoParentCommand(ctx, { revision: ids.child.changeId });

        expect(ctx.host.nav.filesOpened).toHaveLength(0);
        expect(repo.getDescription(ids.p.changeId)).toBe('');
    });

    test('squashRevisionIntoAncestorCommand picks ancestor and squashes', async () => {
        const ids = await buildGraph(repo, [
            { label: 'base', description: 'Base', files: { 'base.txt': 'base' } },
            { label: 'p', parents: ['base'], description: 'Parent', files: { 'p.txt': 'p' } },
            { label: 'child', parents: ['p'], description: '', files: { 'child.txt': 'child' } },
            { label: 'wc', parents: ['child'], isCurrentWorkingCopy: true },
        ]);
        repo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.base.commitId}")`);

        ctx.host.ui.setNextRevisionPromptResponse(ids.p.changeId);

        await squashRevisionIntoAncestorCommand(ctx, { revision: ids.child.changeId });

        expect(repo.getFileContent(ids.p.changeId, 'child.txt')).toBe('child');

        // Verify that prompt only presented mutable ancestors (p), not immutable base or source child
        const quickPick = ctx.host.ui.quickPickCalls[0];
        const values = quickPick.items.map((i) => i.value);
        expect(values).toContain(ids.p.changeId);
        expect(values).not.toContain(ids.base.changeId);
        expect(values).not.toContain(ids.child.changeId);
    });

    test('completeSquashRevisionCommand completes squash and closes editor', async () => {
        const ids = await buildGraph(repo, [
            { label: 'parent', description: 'Parent' },
            { label: 'child', parents: ['parent'], description: 'Child', isCurrentWorkingCopy: true },
        ]);

        const storageDir = getSquashStorageDir(repo.path);
        fs.mkdirSync(storageDir, { recursive: true });
        const metaPath = path.join(storageDir, 'SQUASH_META.json');
        const msgPath = path.join(storageDir, 'SQUASH_MSG');

        fs.writeFileSync(metaPath, JSON.stringify({ revision: '@', parentRev: ids.parent.commitId }));
        fs.writeFileSync(msgPath, 'New combined description\n\n# Comment');

        await completeSquashRevisionCommand(ctx, { message: 'New combined description' });

        expect(repo.getDescription('@-')).toBe('New combined description');

        expect(fs.existsSync(metaPath)).toBe(false);
        expect(fs.existsSync(msgPath)).toBe(false);
    });

    test('completeSquashRevisionCommand prevents concurrent execution', async () => {
        const ids = await buildGraph(repo, [
            { label: 'parent', description: 'Parent' },
            { label: 'child', parents: ['parent'], description: 'Child', isCurrentWorkingCopy: true },
        ]);

        const storageDir = getSquashStorageDir(repo.path);
        fs.mkdirSync(storageDir, { recursive: true });
        fs.writeFileSync(
            path.join(storageDir, 'SQUASH_META.json'),
            JSON.stringify({ revision: '@', parentRev: ids.parent.commitId }),
        );
        fs.writeFileSync(path.join(storageDir, 'SQUASH_MSG'), 'Desc');

        const p1 = completeSquashRevisionCommand(ctx, { message: 'm1' });
        const p2 = completeSquashRevisionCommand(ctx, { message: 'm2' });

        await Promise.all([p1, p2]);

        expect(repo.getDescription('@-')).toBe('m1');
        expect(fs.existsSync(path.join(storageDir, 'SQUASH_META.json'))).toBe(false);
    });

    test('completeSquashRevisionCommand unlinks files and closes editor when message is empty', async () => {
        const ids = await buildGraph(repo, [
            { label: 'parent', description: 'Parent' },
            { label: 'child', parents: ['parent'], description: 'Child', isCurrentWorkingCopy: true },
        ]);

        const storageDir = getSquashStorageDir(repo.path);
        fs.mkdirSync(storageDir, { recursive: true });
        const metaPath = path.join(storageDir, 'SQUASH_META.json');
        const msgPath = path.join(storageDir, 'SQUASH_MSG');

        fs.writeFileSync(metaPath, JSON.stringify({ revision: '@', parentRev: ids.parent.commitId }));
        fs.writeFileSync(msgPath, 'JJ: comment only');

        await completeSquashRevisionCommand(ctx, { message: 'JJ: comment only' });

        expect(repo.getDescription('@-')).toBe('Parent');

        expect(fs.existsSync(metaPath)).toBe(false);
        expect(fs.existsSync(msgPath)).toBe(false);

        expect(ctx.host.ui.warningMessages).toContain('Squash message is empty. Aborting.');
    });

    test('writes SQUASH_META.json with workspaceRoot before opening SQUASH_MSG', async () => {
        await buildGraph(repo, [
            { label: 'parent', description: 'Parent Description', files: { 'file.txt': 'parent content' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'Child Description',
                files: { 'file.txt': 'child content' },
                isCurrentWorkingCopy: true,
            },
        ]);

        const storageDir = getSquashStorageDir(repo.path);
        const metaPath = path.join(storageDir, 'SQUASH_META.json');
        let metaDuringOpen: { revision?: string; parentRev?: string; workspaceRoot?: string } | undefined;

        try {
            vi.spyOn(ctx.host.nav, 'openFile').mockImplementationOnce(async () => {
                expect(fs.existsSync(metaPath)).toBe(true);
                metaDuringOpen = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
            });

            await squashRevisionIntoParentCommand(ctx, {});

            expect(metaDuringOpen?.revision).toBe('@');
            expect(metaDuringOpen?.parentRev).toBeDefined();
            expect(metaDuringOpen?.workspaceRoot).toBeSameFsPath(repo.path);
        } finally {
            fs.rmSync(storageDir, { recursive: true, force: true });
        }
    });

    test('cleans up SQUASH_META.json and SQUASH_MSG when opening SQUASH_MSG fails', async () => {
        await buildGraph(repo, [
            { label: 'parent', description: 'Parent Description', files: { 'file.txt': 'parent content' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'Child Description',
                files: { 'file.txt': 'child content' },
                isCurrentWorkingCopy: true,
            },
        ]);

        const storageDir = getSquashStorageDir(repo.path);
        const metaPath = path.join(storageDir, 'SQUASH_META.json');
        const msgPath = path.join(storageDir, 'SQUASH_MSG');

        vi.spyOn(ctx.host.nav, 'openFile').mockRejectedValueOnce(new Error('open failed'));

        await squashRevisionIntoParentCommand(ctx, {});

        expect(fs.existsSync(metaPath)).toBe(false);
        expect(fs.existsSync(msgPath)).toBe(false);
        expect(ctx.host.ui.errorMessages.some((m) => m.includes('open failed'))).toBe(true);
    });

    test('completeSquashRevisionCommand cleans up and clears inProgress without awaiting actionless notifications', async () => {
        const ids = await buildGraph(repo, [
            { label: 'parent', description: 'Parent' },
            { label: 'child', parents: ['parent'], description: 'Child', isCurrentWorkingCopy: true },
        ]);

        const storageDir = getSquashStorageDir(repo.path);
        fs.mkdirSync(storageDir, { recursive: true });
        const metaPath = path.join(storageDir, 'SQUASH_META.json');
        const msgPath = path.join(storageDir, 'SQUASH_MSG');

        vi.spyOn(ctx.host.ui, 'showInformation').mockImplementationOnce(
            () => new Promise<string | undefined>(() => {}),
        );
        fs.writeFileSync(
            metaPath,
            JSON.stringify({ revision: '@', parentRev: ids.parent.commitId, workspaceRoot: repo.path }),
        );
        fs.writeFileSync(msgPath, 'Combined message');

        await completeSquashRevisionCommand(ctx, { message: 'Combined message' });

        expect(fs.existsSync(metaPath)).toBe(false);
        expect(fs.existsSync(msgPath)).toBe(false);
        expect(ctx.host.nav.closedTabs.some((u) => toFsComparisonKey(u.fsPath) === toFsComparisonKey(msgPath))).toBe(
            true,
        );
        expect(isSquashInProgress(repo.path)).toBe(false);

        vi.spyOn(ctx.host.ui, 'showWarning').mockImplementationOnce(() => new Promise<string | undefined>(() => {}));
        fs.writeFileSync(
            metaPath,
            JSON.stringify({ revision: '@', parentRev: ids.parent.commitId, workspaceRoot: repo.path }),
        );
        fs.writeFileSync(msgPath, 'JJ: only comment');

        await completeSquashRevisionCommand(ctx, { message: 'JJ: only comment' });

        expect(fs.existsSync(metaPath)).toBe(false);
        expect(fs.existsSync(msgPath)).toBe(false);
        expect(isSquashInProgress(repo.path)).toBe(false);
    });

    test('completeSquashRevisionCommand rejects and preserves files when SQUASH_META.json belongs to another repo', async () => {
        const ids = await buildGraph(repo, [
            { label: 'parent', description: 'Parent' },
            { label: 'child', parents: ['parent'], description: 'Child', isCurrentWorkingCopy: true },
        ]);

        const storageDir = getSquashStorageDir(repo.path);
        fs.mkdirSync(storageDir, { recursive: true });
        const metaPath = path.join(storageDir, 'SQUASH_META.json');
        const msgPath = path.join(storageDir, 'SQUASH_MSG');

        try {
            fs.writeFileSync(
                metaPath,
                JSON.stringify({ revision: '@', parentRev: ids.parent.commitId, workspaceRoot: '/other/repo/root' }),
            );
            fs.writeFileSync(msgPath, 'Other repo message');

            await completeSquashRevisionCommand(ctx, { message: 'Other repo message' });

            expect(ctx.host.ui.errorMessages.some((m) => m.includes('Invalid squash metadata.'))).toBe(true);
            expect(fs.existsSync(metaPath)).toBe(true);
            expect(fs.existsSync(msgPath)).toBe(true);
            expect(ctx.host.nav.closedTabs).toHaveLength(0);
            expect(isSquashInProgress(repo.path)).toBe(false);
        } finally {
            fs.rmSync(storageDir, { recursive: true, force: true });
        }
    });
});

describe('squashRevision keep destination message commands', () => {
    let jj: JjService;
    let repo: TestRepo;
    let mockJjRepo: JjRepository;
    let ctx: FakeCommandContext;

    beforeEach(() => {
        repo = new TestRepo();
        repo.init();
        jj = new JjService(repo.path, NO_OP_LOGGER);

        mockJjRepo = createMock<JjRepository>({
            jj,
            rootUri: Uri.file(repo.path),
            refresh: vi.fn().mockResolvedValue(undefined),
        });

        ctx = new FakeCommandContext(mockJjRepo);
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    test('squashRevisionIntoParentKeepMessageCommand preserves parent description and skips SQUASH_MSG when both have descriptions', async () => {
        await buildGraph(repo, [
            { label: 'parent', description: 'Parent Description', files: { 'file.txt': 'parent content' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'Child Description',
                files: { 'file.txt': 'child content', 'new.txt': 'new content' },
                isCurrentWorkingCopy: true,
            },
        ]);

        await squashRevisionIntoParentKeepMessageCommand(ctx, {});

        expect(ctx.host.nav.filesOpened).toHaveLength(0);
        const storageDir = getSquashStorageDir(repo.path);
        expect(fs.existsSync(path.join(storageDir, 'SQUASH_MSG'))).toBe(false);
        expect(fs.existsSync(path.join(storageDir, 'SQUASH_META.json'))).toBe(false);

        expect(repo.getDescription('@-')).toBe('Parent Description');
        expect(repo.getFileContent('@-', 'file.txt')).toBe('child content');
        expect(repo.getFileContent('@-', 'new.txt')).toBe('new content');
        expect(mockJjRepo.refresh).toHaveBeenCalledWith({ reason: 'after squash revision into parent' });
    });

    test('squashRevisionIntoParentKeepMessageCommand discards child description when parent description is empty', async () => {
        await buildGraph(repo, [
            { label: 'parent', description: '', files: { 'file.txt': 'parent content' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'Child Description',
                files: { 'file.txt': 'child content' },
                isCurrentWorkingCopy: true,
            },
        ]);

        await squashRevisionIntoParentKeepMessageCommand(ctx, {});

        expect(ctx.host.nav.filesOpened).toHaveLength(0);
        const storageDir = getSquashStorageDir(repo.path);
        expect(fs.existsSync(path.join(storageDir, 'SQUASH_MSG'))).toBe(false);
        expect(repo.getDescription('@-')).toBe('');
        expect(repo.getFileContent('@-', 'file.txt')).toBe('child content');
    });

    test('squashRevisionIntoParentKeepMessageCommand handles non-working copy revision and multiple parents', async () => {
        const ids = await buildGraph(repo, [
            { label: 'p1', description: 'Parent 1 Description', files: { 'p1.txt': 'p1' } },
            { label: 'p2', description: 'Parent 2 Description', files: { 'p2.txt': 'p2' } },
            {
                label: 'child',
                parents: ['p1', 'p2'],
                description: 'Child Description',
                files: { 'p2.txt': 'p2 modified' },
            },
            { label: 'tip', parents: ['child'], isCurrentWorkingCopy: true },
        ]);

        ctx.host.ui.setNextQuickPickResponse({
            label: 'Parent 2',
            value: ids.p2.commitId,
        });

        await squashRevisionIntoParentKeepMessageCommand(ctx, { revision: ids.child.changeId });

        expect(ctx.host.nav.filesOpened).toHaveLength(0);
        const storageDir = getSquashStorageDir(repo.path);
        expect(fs.existsSync(path.join(storageDir, 'SQUASH_MSG'))).toBe(false);
        expect(fs.existsSync(path.join(storageDir, 'SQUASH_META.json'))).toBe(false);

        expect(repo.getDescription(ids.p2.changeId)).toBe('Parent 2 Description');
        expect(repo.getFileContent(ids.p2.changeId, 'p2.txt')).toBe('p2 modified');
    });

    test('squashRevisionIntoAncestorKeepMessageCommand preserves ancestor description and skips SQUASH_MSG when both have descriptions', async () => {
        const ids = await buildGraph(repo, [
            { label: 'base', description: 'Base', files: { 'base.txt': 'base' } },
            {
                label: 'grandparent',
                parents: ['base'],
                description: 'Grandparent Description',
                files: { 'gp.txt': 'gp' },
            },
            { label: 'parent', parents: ['grandparent'], description: 'Parent Description', files: { 'p.txt': 'p' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'Child Description',
                files: { 'child.txt': 'child' },
            },
            { label: 'wc', parents: ['child'], isCurrentWorkingCopy: true },
        ]);
        repo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.base.commitId}")`);

        ctx.host.ui.setNextRevisionPromptResponse(ids.grandparent.changeId);

        await squashRevisionIntoAncestorKeepMessageCommand(ctx, { revision: ids.child.changeId });

        expect(ctx.host.nav.filesOpened).toHaveLength(0);
        const storageDir = getSquashStorageDir(repo.path);
        expect(fs.existsSync(path.join(storageDir, 'SQUASH_MSG'))).toBe(false);
        expect(fs.existsSync(path.join(storageDir, 'SQUASH_META.json'))).toBe(false);

        expect(repo.getDescription(ids.grandparent.changeId)).toBe('Grandparent Description');
        expect(repo.getFileContent(ids.grandparent.changeId, 'child.txt')).toBe('child');
        expect(mockJjRepo.refresh).toHaveBeenCalledWith({ reason: 'after squash revision into ancestor' });
    });

    test('squashRevisionIntoAncestorKeepMessageCommand discards source description when ancestor description is empty', async () => {
        const ids = await buildGraph(repo, [
            { label: 'base', description: 'Base', files: { 'base.txt': 'base' } },
            { label: 'grandparent', parents: ['base'], description: '', files: { 'gp.txt': 'gp' } },
            { label: 'parent', parents: ['grandparent'], description: 'Parent', files: { 'p.txt': 'p' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'Child Description',
                files: { 'child.txt': 'child' },
                isCurrentWorkingCopy: true,
            },
        ]);
        repo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.base.commitId}")`);

        ctx.host.ui.setNextRevisionPromptResponse(ids.grandparent.changeId);

        await squashRevisionIntoAncestorKeepMessageCommand(ctx, {});

        expect(ctx.host.nav.filesOpened).toHaveLength(0);
        const storageDir = getSquashStorageDir(repo.path);
        expect(fs.existsSync(path.join(storageDir, 'SQUASH_MSG'))).toBe(false);
        expect(repo.getDescription(ids.grandparent.changeId)).toBe('');
        expect(repo.getFileContent(ids.grandparent.changeId, 'child.txt')).toBe('child');
    });

    test('squashRevisionIntoParentKeepMessageCommand preserves parent description when source description is empty', async () => {
        await buildGraph(repo, [
            { label: 'parent', description: 'Parent Description', files: { 'file.txt': 'parent content' } },
            {
                label: 'child',
                parents: ['parent'],
                description: '',
                files: { 'file.txt': 'child content' },
                isCurrentWorkingCopy: true,
            },
        ]);

        await squashRevisionIntoParentKeepMessageCommand(ctx, {});

        expect(ctx.host.nav.filesOpened).toHaveLength(0);
        expect(repo.getDescription('@-')).toBe('Parent Description');
        expect(repo.getFileContent('@-', 'file.txt')).toBe('child content');
    });

    test('squashRevisionIntoParentKeepMessageCommand does not mutate or refresh when parent QuickPick is cancelled', async () => {
        const ids = await buildGraph(repo, [
            { label: 'p1', description: 'Parent 1', files: { 'p1.txt': 'p1' } },
            { label: 'p2', description: 'Parent 2', files: { 'p2.txt': 'p2' } },
            {
                label: 'child',
                parents: ['p1', 'p2'],
                description: 'Child Description',
                files: { 'child.txt': 'child' },
                isCurrentWorkingCopy: true,
            },
        ]);

        ctx.host.ui.setNextQuickPickResponse(undefined);

        await squashRevisionIntoParentKeepMessageCommand(ctx, {});

        expect(mockJjRepo.refresh).not.toHaveBeenCalled();
        expect(repo.getDescription('@')).toBe('Child Description');
        expect(repo.getDescription(ids.p1.changeId)).toBe('Parent 1');
        expect(repo.getDescription(ids.p2.changeId)).toBe('Parent 2');
    });

    test('squashRevisionIntoParentKeepMessageCommand shows error on root revision and immutable parent', async () => {
        await squashRevisionIntoParentKeepMessageCommand(ctx, { revision: 'root()' });
        expect(ctx.host.ui.errorMessages.some((m) => m.includes('Cannot squash a root revision.'))).toBe(true);
        expect(mockJjRepo.refresh).not.toHaveBeenCalled();

        const ids = await buildGraph(repo, [
            { label: 'base', description: 'Immutable Base', files: { 'base.txt': 'base' } },
            {
                label: 'child',
                parents: ['base'],
                description: 'Child Description',
                files: { 'child.txt': 'child' },
                isCurrentWorkingCopy: true,
            },
        ]);
        repo.config('revset-aliases."immutable_heads()"', `commit_id("${ids.base.commitId}")`);

        await squashRevisionIntoParentKeepMessageCommand(ctx, {});
        expect(ctx.host.ui.errorMessages.some((m) => m.includes('Error squashing revision into parent'))).toBe(true);
        expect(mockJjRepo.refresh).not.toHaveBeenCalled();
    });
});
