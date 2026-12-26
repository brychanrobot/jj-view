/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newAfterCommand } from '../../core/commands/new-after';
import type { JjRepository } from '../../core/jj-repository';
import { JjService, NO_OP_LOGGER } from '../../core/jj-service';
import { FakeCommandContext } from '../fake-host-environment';
import { buildGraph, TestRepo } from '../test-repo';
import { createMock } from '../test-utils';

describe('newAfterCommand', () => {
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

    it('should create a new commit after the target commit', async () => {
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const ids = await buildGraph(testRepo, [
            { label: 'root', description: 'root' },
            { label: 'target', parents: ['root'], description: 'target', isCurrentWorkingCopy: true },
        ]);

        await newAfterCommand(ctx, { revisions: [ids.target.commitId] });

        expect(mockJjRepo.refresh).toHaveBeenCalled();
    });

    it('should insert a new commit after target without moving @ when noEdit is true', async () => {
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const ids = await buildGraph(testRepo, [
            { label: 'base', description: 'base' },
            { label: 'target', parents: ['base'], description: 'target', isCurrentWorkingCopy: true },
            { label: 'child', parents: ['target'], description: 'child' },
        ]);

        await newAfterCommand(ctx, { revisions: [ids.target.commitId], noEdit: true });

        expect(mockJjRepo.refresh).toHaveBeenCalledTimes(1);
        expect(testRepo.getChangeId('@')).toBe(ids.target.changeId);
        // target should now have a new child inserted between target and the existing child
        const insertedChildren = await jj.getLog({ revision: `${ids.target.changeId}+`, omitChanges: true });
        expect(insertedChildren).toHaveLength(1);
        const insertedChangeId = insertedChildren[0]?.change_id;
        expect(insertedChangeId).not.toBe(ids.child.changeId);
        expect(testRepo.getParents(ids.child.changeId)).toEqual([insertedChangeId]);
    });
});
