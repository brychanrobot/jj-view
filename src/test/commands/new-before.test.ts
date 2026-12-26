/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newBeforeCommand } from '../../core/commands/new-before';
import type { JjRepository } from '../../core/jj-repository';
import { JjService, NO_OP_LOGGER } from '../../core/jj-service';
import { FakeCommandContext } from '../fake-host-environment';
import { buildGraph, TestRepo } from '../test-repo';
import { createMock } from '../test-utils';

describe('newBeforeCommand', () => {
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

    it('should create a new commit before the target commit', async () => {
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const ids = await buildGraph(testRepo, [
            { label: 'root', description: 'root' },
            { label: 'target', parents: ['root'], description: 'target', isCurrentWorkingCopy: true },
        ]);

        await newBeforeCommand(ctx, { revisions: [ids.target.commitId] });

        expect(mockJjRepo.refresh).toHaveBeenCalled();
    });

    it('should insert a new commit before target without moving @ when noEdit is true', async () => {
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const ids = await buildGraph(testRepo, [
            { label: 'base', description: 'base' },
            { label: 'target', parents: ['base'], description: 'target', isCurrentWorkingCopy: true },
        ]);

        await newBeforeCommand(ctx, { revisions: [ids.target.commitId], noEdit: true });

        expect(mockJjRepo.refresh).toHaveBeenCalledTimes(1);
        const wcChangeId = testRepo.getChangeId('@');
        expect(wcChangeId).toBe(ids.target.changeId);
        // target's parent should now be the newly inserted commit, whose parent is base
        expect(testRepo.getChangeId('@-')).not.toBe(ids.base.changeId);
        expect(testRepo.getChangeId('@--')).toBe(ids.base.changeId);
    });
});
