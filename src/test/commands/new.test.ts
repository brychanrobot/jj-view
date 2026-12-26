/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { newCommand } from '../../core/commands/new';
import type { JjRepository } from '../../core/jj-repository';
import { JjService, NO_OP_LOGGER } from '../../core/jj-service';
import { FakeCommandContext } from '../fake-host-environment';
import { TestRepo } from '../test-repo';
import { createMock } from '../test-utils';

describe('newCommand', () => {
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

    test('creates new empty commit', async () => {
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const beforeChangeId = testRepo.getChangeId('@');
        await newCommand(ctx);
        const afterChangeId = testRepo.getChangeId('@');
        const parents = testRepo.getParents('@');

        expect(afterChangeId).not.toBe(beforeChangeId);
        expect(parents[0]).toBe(beforeChangeId);
    });

    test('creates new empty commit without moving @ when noEdit is true', async () => {
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const beforeChangeId = testRepo.getChangeId('@');
        await newCommand(ctx, { noEdit: true });

        expect(mockJjRepo.refresh).toHaveBeenCalledTimes(1);
        expect(mockJjRepo.refresh).toHaveBeenCalledWith({ reason: 'after new' });
        expect(testRepo.getChangeId('@')).toBe(beforeChangeId);
        const children = await jj.getLog({ revision: '@+', omitChanges: true });
        expect(children).toHaveLength(1);
        expect(children[0]?.change_id).not.toBe(beforeChangeId);
    });

    test('jj.new with noEdit returns the full created change ID while keeping @ unchanged', async () => {
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const beforeChangeId = testRepo.getChangeId('@');
        const createdChangeId = await jj.new({ noEdit: true });

        expect(testRepo.getChangeId('@')).toBe(beforeChangeId);
        const children = await jj.getLog({ revision: '@+', omitChanges: true });
        expect(children).toHaveLength(1);
        expect(createdChangeId).toBe(children[0]?.change_id);
    });
});
