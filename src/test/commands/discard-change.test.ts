/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { discardChangeCommand } from '../../core/commands/discard-change';
import type { JjRepository } from '../../core/jj-repository';
import { JjService, NO_OP_LOGGER } from '../../core/jj-service';
import { Uri } from '../../core/uri-utils';
import { FakeCommandContext } from '../fake-host-environment';
import { TestRepo } from '../test-repo';
import { createMock } from '../test-utils';

describe('discardChangeCommand', () => {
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
        });
        ctx = new FakeCommandContext(mockJjRepo);
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    test('returns early with invalid arguments', async () => {
        const fileName = 'invalid.txt';
        repo.writeFile(fileName, 'content\n');

        const fileUri = Uri.file(path.join(repo.path, fileName));

        // Test with null uri
        await discardChangeCommand(ctx, { uri: null as unknown as Uri, changes: [], index: 0 });
        expect(ctx.host.documents.savedUris).toHaveLength(0);

        // Test with invalid index
        await discardChangeCommand(ctx, { uri: fileUri, changes: [], index: 0 });
        expect(ctx.host.documents.savedUris).toHaveLength(0);

        // Test with non-array changes
        await discardChangeCommand(ctx, { uri: fileUri, changes: 'invalid', index: 0 });
        expect(ctx.host.documents.savedUris).toHaveLength(0);
    });

    test('validates LineChange structure', async () => {
        const fileName = 'validate.txt';
        repo.writeFile(fileName, 'content\n');

        const fileUri = Uri.file(path.join(repo.path, fileName));

        // Invalid change object (missing properties)
        const invalidChanges = [{ originalStartLineNumber: 1 }];
        await discardChangeCommand(ctx, { uri: fileUri, changes: invalidChanges, index: 0 });
        expect(ctx.host.documents.savedUris).toHaveLength(0);
    });

    test('discards change for parent content', async () => {
        const fileName = 'discard.txt';

        repo.writeFile(fileName, 'original\n');
        repo.describe('parent');
        repo.new();
        repo.writeFile(fileName, 'modified\n');

        const fileUri = Uri.file(path.join(repo.path, fileName));

        const changes = [
            {
                originalStartLineNumber: 1,
                originalEndLineNumber: 1,
                modifiedStartLineNumber: 1,
                modifiedEndLineNumber: 1,
            },
        ];

        await discardChangeCommand(ctx, { uri: fileUri, changes, index: 0 });

        expect(ctx.host.documents.savedUris).toContain(fileUri);
    });

    test('handles deletion discard (empty modified range)', async () => {
        const fileName = 'deletion.txt';
        repo.writeFile(fileName, 'keep\ndelete\n');
        repo.describe('parent');
        repo.new();
        repo.writeFile(fileName, 'keep\n');

        const fileUri = Uri.file(path.join(repo.path, fileName));

        // LineChange for a deletion: modifiedEndLineNumber < modifiedStartLineNumber
        const changes = [
            {
                originalStartLineNumber: 2,
                originalEndLineNumber: 2,
                modifiedStartLineNumber: 2,
                modifiedEndLineNumber: 0,
            },
        ];

        await discardChangeCommand(ctx, { uri: fileUri, changes, index: 0 });

        expect(ctx.host.documents.savedUris).toContain(fileUri);
    });

    test('handles addition discard (empty original range)', async () => {
        const fileName = 'addition.txt';
        repo.writeFile(fileName, 'line1\n');
        repo.describe('parent');
        repo.new();
        repo.writeFile(fileName, 'line1\nline2\n');

        const fileUri = Uri.file(path.join(repo.path, fileName));

        // LineChange for an addition: originalEndLineNumber < originalStartLineNumber
        const changes = [
            {
                originalStartLineNumber: 2,
                originalEndLineNumber: 0,
                modifiedStartLineNumber: 2,
                modifiedEndLineNumber: 2,
            },
        ];

        await discardChangeCommand(ctx, { uri: fileUri, changes, index: 0 });

        expect(ctx.host.documents.savedUris).toContain(fileUri);
    });

    test('handles start-of-file deletion discard (modifiedStartLineNumber = 0, modifiedEndLineNumber = 0)', async () => {
        const fileName = 'start-deletion.txt';
        repo.writeFile(fileName, 'line1\nline2\nline3\n');
        repo.describe('parent');
        repo.new();
        repo.writeFile(fileName, 'line2\nline3\n');

        const fileUri = Uri.file(path.join(repo.path, fileName));

        // VS Code reports 0, 0 for deletion at start of file
        const changes = [
            {
                originalStartLineNumber: 1,
                originalEndLineNumber: 1,
                modifiedStartLineNumber: 0,
                modifiedEndLineNumber: 0,
            },
        ];

        await discardChangeCommand(ctx, { uri: fileUri, changes, index: 0 });

        expect(ctx.host.documents.savedUris).toContain(fileUri);
    });

    test('drops concurrent invocation on same URI while allowing different URI and subsequent calls', async () => {
        const fileA = 'a.txt';
        const fileB = 'b.txt';
        repo.writeFile(fileA, 'origA\n');
        repo.writeFile(fileB, 'origB\n');
        repo.describe('parent');
        repo.new();
        repo.writeFile(fileA, 'modA\n');
        repo.writeFile(fileB, 'modB\n');

        const uriA = Uri.file(path.join(repo.path, fileA));
        const uriB = Uri.file(path.join(repo.path, fileB));
        const changes = [
            {
                originalStartLineNumber: 1,
                originalEndLineNumber: 1,
                modifiedStartLineNumber: 1,
                modifiedEndLineNumber: 1,
            },
        ];

        let releaseFirst!: () => void;
        let firstStarted!: () => void;
        const firstStartedPromise = new Promise<void>((resolve) => {
            firstStarted = resolve;
        });
        const firstGate = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });

        const replaceSpy = vi
            .spyOn(ctx.host.documents, 'replaceLineRangeAndSave')
            .mockImplementationOnce(async () => {
                firstStarted();
                await firstGate;
            })
            .mockResolvedValue(undefined);

        const callA1 = discardChangeCommand(ctx, { uri: uriA, changes, index: 0 });
        try {
            await firstStartedPromise;

            // Concurrent duplicate on same URI should be dropped immediately
            await discardChangeCommand(ctx, { uri: uriA, changes, index: 0 });
            expect(replaceSpy).toHaveBeenCalledTimes(1);

            // Concurrent call on different URI proceeds independently
            await discardChangeCommand(ctx, { uri: uriB, changes, index: 0 });
            expect(replaceSpy).toHaveBeenCalledTimes(2);
        } finally {
            releaseFirst();
            await callA1;
        }

        // Subsequent call after completion runs normally
        await discardChangeCommand(ctx, { uri: uriA, changes, index: 0 });
        expect(replaceSpy).toHaveBeenCalledTimes(3);

        // Guard is released immediately after an error, before error notification dismissal
        let dismissError!: () => void;
        let errorShown!: () => void;
        const errorShownPromise = new Promise<void>((resolve) => {
            errorShown = resolve;
        });
        const errorGate = new Promise<string | undefined>((resolve) => {
            dismissError = () => resolve(undefined);
        });
        const showErrorSpy = vi.spyOn(ctx.host.ui, 'showErrorMessage').mockImplementationOnce(() => {
            errorShown();
            return errorGate;
        });
        replaceSpy.mockRejectedValueOnce(new Error('save failed'));
        const failingCall = discardChangeCommand(ctx, { uri: uriA, changes, index: 0 });
        try {
            await errorShownPromise;
            expect(replaceSpy).toHaveBeenCalledTimes(4);

            // Retry succeeds immediately even while error toast is still open
            await discardChangeCommand(ctx, { uri: uriA, changes, index: 0 });
            expect(replaceSpy).toHaveBeenCalledTimes(5);
        } finally {
            dismissError();
            await failingCall;
            showErrorSpy.mockRestore();
        }
    });
});
