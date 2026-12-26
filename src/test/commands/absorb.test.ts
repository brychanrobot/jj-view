/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { absorbCommand, formatAbsorbSummary } from '../../core/commands/absorb';
import type { JjRepository } from '../../core/jj-repository';
import { JjService, NO_OP_LOGGER } from '../../core/jj-service';
import { FakeCommandContext } from '../fake-host-environment';
import { buildGraph, TestRepo } from '../test-repo';
import { createMock } from '../test-utils';

describe('absorbCommand', () => {
    let jj: JjService;
    let repo: TestRepo | undefined;
    let mockJjRepo: JjRepository;
    let ctx: FakeCommandContext;

    beforeEach(() => {
        repo = new TestRepo();
        repo.init();
        jj = new JjService(repo.path, NO_OP_LOGGER);

        mockJjRepo = createMock<JjRepository>({
            jj,
            refresh: vi.fn().mockResolvedValue(undefined),
        });

        ctx = new FakeCommandContext(mockJjRepo);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await repo?.dispose();
        repo = undefined;
    });

    it('should absorb working copy changes and notify with summary', async () => {
        const fileName = 'file.txt';
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const ids = await buildGraph(testRepo, [
            { label: 'parent', description: 'parent', files: { [fileName]: 'line1\nline2\n' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: { [fileName]: 'line1\nline2 modified\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        const showInfoSpy = vi.spyOn(ctx.host.ui, 'showInformation');
        await absorbCommand(ctx, {});

        expect(mockJjRepo.refresh).toHaveBeenCalledTimes(1);
        expect(mockJjRepo.refresh).toHaveBeenCalledWith({ reason: 'after absorb' });

        const parentContent = testRepo.getFileContent('@-', fileName);
        expect(parentContent).toBe('line1\nline2 modified\n');

        expect(showInfoSpy).toHaveBeenCalledTimes(1);
        const message = showInfoSpy.mock.calls[0]?.[0];
        expect(message).toContain('Absorbed changes into');
        expect(message).toContain(ids.parent.changeId.slice(0, 8));
    });

    it('should absorb from specific revision', async () => {
        const fileName = 'rev-absorb.txt';
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const ids = await buildGraph(testRepo, [
            { label: 'root', description: 'root', files: { [fileName]: 'base\n' } },
            {
                label: 'A',
                parents: ['root'],
                description: 'A',
                files: { [fileName]: 'base\nlineA\n' },
            },
            {
                label: 'B',
                parents: ['A'],
                description: 'B',
                files: { [fileName]: 'base\nlineA modified\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        const showInfoSpy = vi.spyOn(ctx.host.ui, 'showInformation');
        const commitBId = ids.B.commitId;
        await absorbCommand(ctx, { fromRevision: commitBId });

        expect(mockJjRepo.refresh).toHaveBeenCalledTimes(1);
        expect(mockJjRepo.refresh).toHaveBeenCalledWith({ reason: 'after absorb' });

        const contentA = testRepo.getFileContent(ids.A.changeId, fileName);
        expect(contentA).toBe('base\nlineA modified\n');

        expect(showInfoSpy).toHaveBeenCalledTimes(1);
        const message = showInfoSpy.mock.calls[0]?.[0];
        expect(message).toContain('Absorbed changes into');
        expect(message).toContain(ids.A.changeId.slice(0, 8));
    });

    it('should report when nothing could be absorbed', async () => {
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        await buildGraph(testRepo, [
            { label: 'parent', description: 'parent', files: { 'a.txt': 'hello\n' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: { 'new-only.txt': 'brand new file\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        const showInfoSpy = vi.spyOn(ctx.host.ui, 'showInformation');
        await absorbCommand(ctx, {});

        expect(mockJjRepo.refresh).toHaveBeenCalledTimes(1);
        expect(showInfoSpy).toHaveBeenCalledTimes(1);
        expect(showInfoSpy.mock.calls[0]?.[0]).toBe('Nothing changed.');
    });

    it('should not block on unresolved showInformation promise', async () => {
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        await buildGraph(testRepo, [
            { label: 'parent', description: 'parent', files: { 'a.txt': 'line1\n' } },
            {
                label: 'child',
                parents: ['parent'],
                description: 'child',
                files: { 'a.txt': 'line1 modified\n' },
                isCurrentWorkingCopy: true,
            },
        ]);

        const showInfoSpy = vi.spyOn(ctx.host.ui, 'showInformation').mockReturnValue(new Promise(() => {}));
        await absorbCommand(ctx, {});

        expect(showInfoSpy).toHaveBeenCalledTimes(1);
        expect(mockJjRepo.refresh).toHaveBeenCalledTimes(1);
    });

    it('formatAbsorbSummary falls back and normalizes whitespace and line breaks', () => {
        expect(formatAbsorbSummary({ stdout: '', stderr: '' })).toBe('Absorb completed.');
        expect(formatAbsorbSummary({ stdout: '   \r\n\t  ', stderr: '  \n ' })).toBe('Absorb completed.');
        expect(formatAbsorbSummary({ stdout: '  Nothing changed. \n', stderr: '' })).toBe('Nothing changed.');
        expect(
            formatAbsorbSummary({
                stdout: '',
                stderr: 'Absorbed changes into 1 revision:\r\n  abc123 parent\r\n\r\nRebased 1 descendant commits.\r\n',
            }),
        ).toBe('Absorbed changes into 1 revision: abc123 parent; Rebased 1 descendant commits.');
        expect(
            formatAbsorbSummary({
                stdout: 'Nothing changed.',
                stderr: 'Warning: example notice',
            }),
        ).toBe('Warning: example notice; Nothing changed.');
    });
});
