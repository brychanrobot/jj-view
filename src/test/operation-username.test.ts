/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JjService, NO_OP_LOGGER } from '../core/jj-service';
import { TestRepo } from './test-repo';
import { FakeConfigStore } from './test-utils';

describe('JjService operationUsername setting (#664)', () => {
    let repo: TestRepo | undefined;
    let savedOpUsername: string | undefined;

    beforeEach(() => {
        savedOpUsername = process.env.JJ_OP_USERNAME;
        repo = new TestRepo();
        repo.init();
    });

    afterEach(async () => {
        if (savedOpUsername === undefined) {
            delete process.env.JJ_OP_USERNAME;
        } else {
            process.env.JJ_OP_USERNAME = savedOpUsername;
        }
        await repo?.dispose();
    });

    it('overrides JJ_OP_USERNAME when jj-view.operationUsername is configured', async () => {
        process.env.JJ_OP_USERNAME = 'ambient-user';
        const config = new FakeConfigStore({ operationUsername: '  jj-view-bot  ' });
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const jj = new JjService(testRepo.path, NO_OP_LOGGER, {
            getConfig: (key, defaultValue) => config.get(key, defaultValue),
        });

        await jj.describe('test operation username', '@');

        const user = testRepo.getCurrentOperationUser();
        expect(user.startsWith('jj-view-bot@')).toBe(true);
    });

    it('leaves JJ_OP_USERNAME unset when jj-view.operationUsername is empty or whitespace', async () => {
        process.env.JJ_OP_USERNAME = 'ambient-user';
        const config = new FakeConfigStore({ operationUsername: '   ' });
        const testRepo = repo;
        if (!testRepo) {
            throw new Error('TestRepo not initialized');
        }
        const jj = new JjService(testRepo.path, NO_OP_LOGGER, {
            getConfig: (key, defaultValue) => config.get(key, defaultValue),
        });

        await jj.describe('test empty operation username', '@');

        const user = testRepo.getCurrentOperationUser();
        expect(user.startsWith('ambient-user@')).toBe(true);
    });
});
