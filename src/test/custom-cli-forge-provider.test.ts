/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CodeForgeRegistry } from '../core/code-forge-registry';
import { CodeForgeService } from '../core/code-forge-service';
import { uploadCommand } from '../core/commands/upload';
import type { CustomCliForgeProvider } from '../core/custom-cli-forge-provider';
import type { JjRepository } from '../core/jj-repository';
import { JjRepositoryManager } from '../core/jj-repository-manager';
import { JjService, NO_OP_LOGGER } from '../core/jj-service';
import { JjViewFsService } from '../core/jj-view-fs-service';
import { createUploadedFileUri, Uri } from '../core/uri-utils';
import { FakeCommandContext, FakeHostEnvironment } from './fake-host-environment';
import { buildGraph, TestRepo } from './test-repo';
import { createMock, createMockLogOutputChannel } from './test-utils';

describe('CustomCliForgeProvider and CodeForge Integration', () => {
    let tempDir: string;
    let adapterScriptPath: string;
    let adapterStatePath: string;
    let testRepo: TestRepo;
    let jjService: JjService;
    let host: FakeHostEnvironment;
    let registry: CodeForgeRegistry;
    let codeForgeService: CodeForgeService;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-cli-test-'));
        adapterScriptPath = path.join(tempDir, 'adapter.mjs');
        adapterStatePath = path.join(tempDir, 'adapter-state.json');

        const scriptContent = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

if (process.argv[2] !== 'serve') {
    console.error('Expected serve subcommand, got: ' + process.argv[2]);
    process.exit(2);
}

const stateFile = process.env.TEST_ADAPTER_STATE_FILE;

function readState() {
    if (!stateFile || !fs.existsSync(stateFile)) return {};
    try {
        return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
        return {};
    }
}

function writeState(state) {
    if (stateFile) {
        fs.writeFileSync(stateFile, JSON.stringify(state));
    }
}

function respond(id, result) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}

function respondError(id, code, message) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.method === '$/cancelRequest') return;
    const params = req.params || {};
    const state = readState();

    if (req.method === 'detect') {
        if (state.detected === false) {
            respond(req.id, { detected: false });
            return;
        }
        respond(req.id, {
            detected: true,
            id: 'custom-forge',
            displayName: 'Custom Forge',
            changeTerm: 'Change',
            uploadModel: state.uploadModel || 'revision',
            managedBookmarkPattern: '^change/(\\\\d+)$',
            ...(state.supportsStackSync !== undefined ? { supportsStackSync: state.supportsStackSync } : {}),
        });
        return;
    }

    if (req.method === 'statuses') {
        const revisions = Array.isArray(params.revisions) ? params.revisions : [];
        const rows = revisions.map((rev) => {
            if (state[rev] !== undefined) {
                return {
                    commitId: rev,
                    changeId: state[rev]?.changeId ?? ('change-' + rev.substring(0, 8)),
                    info: state[rev]?.info
                };
            }
            return {
                commitId: rev,
                changeId: 'change-' + rev.substring(0, 8),
                info: {
                    id: '12345',
                    number: 12345,
                    url: 'https://review.example.com/change/12345',
                    status: 'NEW',
                    currentRevision: rev,
                    contentSynced: true,
                    parentSynced: true,
                    synced: true,
                    submittable: true,
                    unresolvedComments: 1
                }
            };
        });
        respond(req.id, rows);
        return;
    }

    if (req.method === 'upload') {
        const rev = params.revision || 'unknown';
        state.lastUploadedRevision = rev;
        state.lastUploadWorkspaceRoot = params.workspaceRoot;
        writeState(state);
        respond(req.id, { output: 'Uploaded CL 12345 (revision ' + rev + ')' });
        return;
    }

    if (req.method === 'prepareStack') {
        state.lastPrepareStack = params.stack;
        writeState(state);
        respond(req.id, {});
        return;
    }

    if (req.method === 'syncStack') {
        state.lastSyncStack = params.stack;
        writeState(state);
        respond(req.id, state.syncStackResult || {
            created: (params.stack || []).map((node, i) => ({
                changeId: node.changeId,
                prNumber: 100 + i,
                url: 'https://review.example.com/pull/' + (100 + i),
                base: i === 0 ? 'main' : params.stack[i - 1].bookmark,
                head: node.bookmark,
            })),
            retargeted: [],
            unchanged: [],
        });
        return;
    }

    if (req.method === 'listComments') {
        state.lastListCommentsCwd = params.workspaceRoot;
        state.listCommentsCalls = (state.listCommentsCalls ?? 0) + 1;
        writeState(state);
        if (state.customThreads) {
            respond(req.id, state.customThreads);
            return;
        }
        respond(req.id, [
            {
                id: 'thread-1',
                filePath: 'foo.txt',
                line: 2,
                isResolved: false,
                comments: [
                    {
                        id: 'c1',
                        author: { name: 'Reviewer' },
                        body: 'Please check this line',
                        createdAt: '2026-10-20T12:00:00Z'
                    }
                ]
            },
            {
                id: 'thread-2',
                filePath: '',
                isResolved: true,
                comments: [
                    {
                        id: 'c2',
                        author: { name: 'Reviewer' },
                        body: 'Change-level review comment',
                        createdAt: '2026-10-20T12:05:00Z'
                    }
                ]
            }
        ]);
        return;
    }

    if (req.method === 'replyComment') {
        state.lastReplyCommentCwd = params.workspaceRoot;
        writeState(state);
        respond(req.id, {
            id: 'reply-1',
            author: { name: 'Me' },
            body: params.body || '',
            createdAt: '2026-10-20T12:10:00Z'
        });
        return;
    }

    if (req.method === 'resolveComment') {
        state.lastResolveCommentCwd = params.workspaceRoot;
        writeState(state);
        respond(req.id, {});
        return;
    }

    if (req.method === 'getFileContent') {
        state.getFileContentCalls = (state.getFileContentCalls || 0) + 1;
        writeState(state);
        if (state.failGetFileContent) {
            respondError(req.id, -32000, 'Simulated transient adapter failure');
            return;
        }
        const entry = state.fileContents && state.fileContents[params.changeId + ':' + params.revision + ':' + params.path];
        respond(req.id, entry !== undefined ? entry : { found: false });
        return;
    }

    respondError(req.id, -32601, 'Unknown method: ' + req.method);
});
`;
        fs.writeFileSync(adapterScriptPath, scriptContent, { mode: 0o755 });
        fs.writeFileSync(adapterStatePath, JSON.stringify({}));
        process.env.TEST_ADAPTER_STATE_FILE = adapterStatePath;

        testRepo = new TestRepo();
        testRepo.init();
        jjService = new JjService(testRepo.path, NO_OP_LOGGER);

        host = new FakeHostEnvironment();
        host.config.set('codeForge.adapterCommand', adapterScriptPath);

        registry = new CodeForgeRegistry();
        codeForgeService = new CodeForgeService(testRepo.path, jjService, registry, host, NO_OP_LOGGER);
    });

    afterEach(async () => {
        delete process.env.TEST_ADAPTER_STATE_FILE;
        await host.system.forge?.dispose?.();
        codeForgeService.dispose();
        registry.dispose();
        await testRepo.dispose();
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
            // ignore
        }
    });

    test('detect activates Custom Forge provider with configured schema and settings', async () => {
        const detected = await codeForgeService.detectActiveProvider(true);
        expect(detected).toBe(true);

        const activeProvider = codeForgeService.activeProvider;
        expect(activeProvider).toBeDefined();
        expect(activeProvider?.id).toBe('custom-forge');
        expect(activeProvider?.displayName).toBe('Custom Forge');
        expect(activeProvider?.changeTerm).toBe('Change');
        expect(activeProvider?.uploadModel).toBe('revision');
        expect(activeProvider?.isManagedBookmark?.('change/12345')).toBe(true);
        expect(activeProvider?.isManagedBookmark?.('change/999999')).toBe(true);
        expect(activeProvider?.isManagedBookmark?.('my-feature')).toBe(false);
    });

    test('UI-level bookmark filtering hides managed bookmarks while JjService returns raw bookmarks', async () => {
        await codeForgeService.detectActiveProvider(true);

        const ids = await buildGraph(testRepo, [
            {
                label: 'commitA',
                description: 'first commit',
                files: { 'file.txt': 'line 1\n' },
                bookmarks: ['change/12345', 'my-feature'],
            },
        ]);

        // JjService.getBookmarks() returns raw repository bookmarks (unfiltered)
        const bookmarks = await jjService.getBookmarks();
        const bookmarkNames = bookmarks.map((b) => b.name);
        expect(bookmarkNames).toContain('my-feature');
        expect(bookmarkNames).toContain('change/12345');

        // JjService.getLog() returns raw commit bookmarks (unfiltered)
        const logEntries = await jjService.getLog({ revision: ids.commitA.commitId });
        expect(logEntries).toHaveLength(1);
        expect((logEntries[0].bookmarks ?? []).map((b) => b.name)).toEqual(
            expect.arrayContaining(['change/12345', 'my-feature']),
        );

        // CodeForgeService.populateCodeForgeInfo filters out managed bookmarks for UI display
        codeForgeService.populateCodeForgeInfo(logEntries);
        expect((logEntries[0].bookmarks ?? []).map((b) => b.name)).toEqual(['my-feature']);
    });

    test('fetchStatuses and populateCodeForgeInfo handle sync and local amendment needsUpload transition', async () => {
        await codeForgeService.detectActiveProvider(true);

        const ids = await buildGraph(testRepo, [
            {
                label: 'commitA',
                description: 'commit for status test',
                files: { 'file.txt': 'initial content\n' },
            },
        ]);
        const commitId = ids.commitA.commitId;
        const changeId = ids.commitA.changeId;

        // Configure adapter state with synced status
        const initialState = {
            [commitId]: {
                changeId,
                info: {
                    id: '12345',
                    number: 12345,
                    url: 'https://review.example.com/change/12345',
                    status: 'NEW',
                    currentRevision: commitId,
                    contentSynced: true,
                    parentSynced: true,
                    synced: true,
                    submittable: true,
                    unresolvedComments: 0,
                },
            },
        };
        fs.writeFileSync(adapterStatePath, JSON.stringify(initialState));

        const updated = await codeForgeService.ensureFreshStatuses([{ commitId, changeId }]);
        expect(updated).toBe(true);

        const entries = await jjService.getLog({ revision: commitId });
        expect(entries).toHaveLength(1);
        codeForgeService.populateCodeForgeInfo(entries);

        expect(entries[0].codeForgeNeedsUpload).toBe(false);
        expect(entries[0].codeForgeChange?.contentSynced).toBe(true);
        expect(entries[0].codeForgeChange?.synced).toBe(true);

        // Amend the commit locally so commitId changes while changeId remains the same
        testRepo.describe('updated commit message', changeId);
        const amendedCommitId = testRepo.getCommitId(changeId);
        expect(amendedCommitId).not.toBe(commitId);

        const amendedEntries = await jjService.getLog({ revision: amendedCommitId });
        expect(amendedEntries).toHaveLength(1);
        codeForgeService.populateCodeForgeInfo(amendedEntries);

        // Immediate transition to codeForgeNeedsUpload: true before next background poll
        expect(amendedEntries[0].codeForgeNeedsUpload).toBe(true);
        expect(amendedEntries[0].codeForgeChange?.contentSynced).toBe(false);
        expect(amendedEntries[0].codeForgeChange?.synced).toBe(false);
    });

    test('uploadCommand invokes adapter upload via forge daemon', async () => {
        await codeForgeService.detectActiveProvider(true);

        const ids = await buildGraph(testRepo, [
            {
                label: 'commitA',
                description: 'commit to upload',
                files: { 'file.txt': 'uploaded file\n' },
            },
        ]);
        const commitId = ids.commitA.commitId;

        const mockRepo = createMock<JjRepository>({
            jj: jjService,
            codeForge: codeForgeService,
            refresh: vi.fn().mockResolvedValue(undefined),
        });

        const ctx = new FakeCommandContext(mockRepo, host);
        await uploadCommand(ctx, { revision: commitId });

        // Verify adapter received upload --revision
        const savedState = JSON.parse(fs.readFileSync(adapterStatePath, 'utf8')) as {
            lastUploadedRevision?: string;
        };
        expect(savedState.lastUploadedRevision).toBe(commitId);
        expect(ctx.host.ui.infoMessages).toContain('Upload successful');
        expect(mockRepo.refresh).toHaveBeenCalled();
    });

    test('comments integration and getCommitDiffHunks computation across commits', async () => {
        await codeForgeService.detectActiveProvider(true);
        const provider = codeForgeService.activeProvider as CustomCliForgeProvider;
        expect(provider).toBeDefined();

        // 1. Comment threads (including file-level and change-level)
        const threads = await provider.getCommentThreads('change-123');
        expect(threads).toHaveLength(2);
        expect(threads[0].filePath).toBe('foo.txt');
        expect(threads[0].line).toBe(2);
        expect(threads[1].filePath).toBe('');

        // 2. Reply to comment
        const reply = await provider.replyToCommentThread('change-123', threads[0], 'Acknowledged', true);
        expect(reply.id).toBe('reply-1');
        expect(reply.body).toBe('Acknowledged');

        // 3. Resolve comment
        await expect(provider.resolveCommentThread('change-123', threads[0], true)).resolves.toBeUndefined();

        // Verify cwd was passed to list-comments, reply-comment, and resolve-comment
        const expectedCwd = fs.realpathSync(testRepo.path);
        const savedState = JSON.parse(fs.readFileSync(adapterStatePath, 'utf8')) as {
            lastListCommentsCwd?: string;
            lastReplyCommentCwd?: string;
            lastResolveCommentCwd?: string;
        };
        expect(fs.realpathSync(savedState.lastListCommentsCwd ?? '')).toBeSameFsPath(expectedCwd);
        expect(fs.realpathSync(savedState.lastReplyCommentCwd ?? '')).toBeSameFsPath(expectedCwd);
        expect(fs.realpathSync(savedState.lastResolveCommentCwd ?? '')).toBeSameFsPath(expectedCwd);

        // 4. JjService.getCommitDiffHunks using jj diff --git --context=0
        const ids = await buildGraph(testRepo, [
            {
                label: 'base',
                description: 'base version',
                files: { 'foo.txt': 'line 1\nline 2\nline 3\nline 4\nline 5\n' },
            },
            {
                label: 'second',
                parents: ['base'],
                description: 'second version',
                files: { 'foo.txt': 'line 1\nline 2 modified\nline 3\nline 4\nline 5\nline 6\n' },
            },
        ]);

        const diffHunksMap = await jjService.getCommitDiffHunks(ids.base.commitId, ids.second.commitId, ['foo.txt']);
        expect(diffHunksMap).toBeDefined();
        expect(diffHunksMap?.has('foo.txt')).toBe(true);

        const fooHunks = diffHunksMap?.get('foo.txt');
        expect(fooHunks).toBeDefined();
        expect(fooHunks?.length).toBeGreaterThan(0);
    });

    test('draft comment metrics, upload cache invalidation, and populateCodeForgeInfo bookmark filtering', async () => {
        const ids = await buildGraph(testRepo, [
            {
                label: 'commitA',
                description: 'commit with drafts and managed bookmark',
                files: { 'file.txt': 'content\n' },
                bookmarks: ['change/12345', 'user-branch'],
            },
        ]);
        const commitId = ids.commitA.commitId;
        const changeId = ids.commitA.changeId;

        // Fetch log BEFORE detectActiveProvider runs (simulating startup race)
        const preDetectEntries = await jjService.getLog({ revision: commitId });
        expect((preDetectEntries[0]?.bookmarks ?? []).map((b) => b.name)).toContain('change/12345');

        await codeForgeService.detectActiveProvider(true);
        const provider = codeForgeService.activeProvider as CustomCliForgeProvider;

        const stateWithDrafts = {
            [commitId]: {
                changeId,
                info: {
                    id: '12345',
                    number: 12345,
                    url: 'https://review.example.com/change/12345',
                    status: 'NEW',
                    currentRevision: commitId,
                    contentSynced: true,
                    parentSynced: true,
                    synced: true,
                    submittable: false,
                    unresolvedComments: 1,
                    hasDraftComments: true,
                },
            },
            customThreads: [
                {
                    id: 'thread-unresolved',
                    filePath: 'file.txt',
                    line: 1,
                    isResolved: false,
                    comments: [
                        {
                            id: 'c1',
                            author: { name: 'Reviewer' },
                            body: 'Fix this',
                            createdAt: '2026-10-20T12:00:00Z',
                            isDraft: false,
                        },
                        {
                            id: 'r1',
                            author: { name: 'Author' },
                            body: 'Done (draft)',
                            createdAt: '2026-10-20T12:05:00Z',
                            isDraft: true,
                        },
                    ],
                },
                {
                    id: 'thread-draft-root',
                    filePath: 'file.txt',
                    line: 2,
                    isResolved: false,
                    comments: [
                        {
                            id: 'c2',
                            author: { name: 'Author' },
                            body: 'Self-review draft note',
                            createdAt: '2026-10-20T12:06:00Z',
                            isDraft: true,
                        },
                    ],
                },
            ],
        };
        fs.writeFileSync(adapterStatePath, JSON.stringify(stateWithDrafts));

        await codeForgeService.ensureFreshStatuses([{ commitId, changeId }]);

        // populateCodeForgeInfo filters out managed change/12345 even on pre-detect log entries
        codeForgeService.populateCodeForgeInfo(preDetectEntries);
        expect((preDetectEntries[0]?.bookmarks ?? []).map((b) => b.name)).toEqual(['user-branch']);
        expect(preDetectEntries[0]?.codeForgeChange?.draftComments).toBe(1);

        // Fetching comment threads refines draftComments, draftResponses, and addressedThreads
        const threads = await provider.getCommentThreads('12345');
        expect(threads).toHaveLength(2);

        const updatedInfo = provider.getCachedChangeInfo(changeId, undefined, undefined, commitId);
        expect(updatedInfo?.draftComments).toBe(1);
        expect(updatedInfo?.draftResponses).toBe(1);
        expect(updatedInfo?.addressedThreads).toBe(1);
        expect(updatedInfo?.hasDraftResponses).toBe(true);

        // Second call to getCommentThreads('12345') hits cache
        await provider.getCommentThreads('12345');
        let currentState = JSON.parse(fs.readFileSync(adapterStatePath, 'utf8')) as { listCommentsCalls?: number };
        expect(currentState.listCommentsCalls).toBe(1);

        // Uploading by commitId invalidates commentsCache for '12345'
        await provider.uploadRevision(commitId, jjService);
        await provider.getCommentThreads('12345');
        currentState = JSON.parse(fs.readFileSync(adapterStatePath, 'utf8')) as { listCommentsCalls?: number };
        expect(currentState.listCommentsCalls).toBe(2);
    });

    test('computes rebase-aware contentSynced when adapter omits contentSynced and serves get-file-content for string IDs with number 0', async () => {
        testRepo.new(['root()'], 'base');
        testRepo.writeFile('base.txt', 'base\n');
        const base1Sha = testRepo.getCommitId('@');

        testRepo.new([base1Sha], 'Custom CL feature');
        testRepo.writeFile('src/app.ts', 'export const app = 1;\n');
        const featOrig = testRepo.getChangeAndCommitId('@');
        const uploadedSha = featOrig.commitId;

        testRepo.new([base1Sha], 'upstream advance');
        testRepo.writeFile('upstream.txt', 'up\n');
        const base2Sha = testRepo.getCommitId('@');

        testRepo.rebase({ revision: featOrig.changeId, destination: base2Sha });
        const [rebasedEntry] = await jjService.getLog({ revision: featOrig.changeId, limit: 1, omitChanges: false });

        const binaryBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
        const remoteMissingSha = 'f00dbabe'.repeat(5);

        fs.writeFileSync(
            adapterStatePath,
            JSON.stringify({
                [rebasedEntry.commit_id]: {
                    changeId: rebasedEntry.change_id,
                    info: {
                        id: 'cl-alpha',
                        number: 0,
                        url: 'https://review.example.com/cl-alpha',
                        status: 'NEW',
                        currentRevision: uploadedSha,
                        parentSynced: false,
                    },
                },
                fileContents: {
                    [`cl-alpha:${remoteMissingSha}:docs/readme.txt`]: {
                        content: 'Hello from custom adapter\n',
                    },
                    [`cl-alpha:${remoteMissingSha}:assets/logo.bin`]: {
                        contentBase64: Buffer.from(binaryBytes).toString('base64'),
                    },
                },
            }),
        );

        await codeForgeService.detectActiveProvider(true);
        await codeForgeService.ensureFreshStatuses([
            {
                commitId: rebasedEntry.commit_id,
                changeId: rebasedEntry.change_id,
                description: rebasedEntry.description,
                bookmarks: [],
                parents: rebasedEntry.parents,
                changes: rebasedEntry.changes,
            },
        ]);

        const provider = codeForgeService.activeProvider as CustomCliForgeProvider;
        const syncedInfo = provider.getCachedChangeInfo(
            rebasedEntry.change_id,
            rebasedEntry.description,
            undefined,
            rebasedEntry.commit_id,
        );
        expect(syncedInfo?.contentSynced).toBe(true);
        expect(syncedInfo?.synced).toBe(false);
        expect(syncedInfo?.files?.['src/app.ts']?.newSha).toMatch(/^[0-9a-f]{40}$/);

        // Local modification sets contentSynced to false
        testRepo.edit(featOrig.changeId);
        testRepo.writeFile('src/app.ts', 'export const app = 2;\n');
        const [editedEntry] = await jjService.getLog({ revision: featOrig.changeId, limit: 1, omitChanges: false });
        const rawState = JSON.parse(fs.readFileSync(adapterStatePath, 'utf8')) as Record<string, unknown>;
        rawState[editedEntry.commit_id] = rawState[rebasedEntry.commit_id];
        fs.writeFileSync(adapterStatePath, JSON.stringify(rawState));

        await codeForgeService.ensureFreshStatuses([
            {
                commitId: editedEntry.commit_id,
                changeId: editedEntry.change_id,
                description: editedEntry.description,
                bookmarks: [],
                parents: editedEntry.parents,
                changes: editedEntry.changes,
            },
        ]);
        const editedInfo = provider.getCachedChangeInfo(
            editedEntry.change_id,
            editedEntry.description,
            undefined,
            editedEntry.commit_id,
        );
        expect(editedInfo?.contentSynced).toBe(false);

        // getUploadedFileContent decodes UTF-8, base64 binary, and { found: false }
        const utf8Result = await provider.getUploadedFileContent({
            changeId: 'cl-alpha',
            changeNumber: 0,
            revisionId: remoteMissingSha,
            filePath: '/docs/readme.txt',
        });
        expect(new TextDecoder().decode(utf8Result)).toBe('Hello from custom adapter\n');

        const binResult = await provider.getUploadedFileContent({
            changeId: 'cl-alpha',
            changeNumber: 0,
            revisionId: remoteMissingSha,
            filePath: 'assets/logo.bin',
        });
        expect(binResult).toEqual(binaryBytes);

        const notFoundResult = await provider.getUploadedFileContent({
            changeId: 'cl-alpha',
            changeNumber: 0,
            revisionId: remoteMissingSha,
            filePath: 'missing.txt',
        });
        expect(notFoundResult).toBeUndefined();

        // Transient process failure throws and does not cache failure
        const retryState = JSON.parse(fs.readFileSync(adapterStatePath, 'utf8')) as Record<string, unknown>;
        retryState.failGetFileContent = true;
        (retryState.fileContents as Record<string, unknown>)[`cl-alpha:${remoteMissingSha}:retry.txt`] = {
            content: 'Recovered content',
        };
        fs.writeFileSync(adapterStatePath, JSON.stringify(retryState));

        await expect(
            provider.getUploadedFileContent({
                changeId: 'cl-alpha',
                changeNumber: 0,
                revisionId: remoteMissingSha,
                filePath: 'retry.txt',
            }),
        ).rejects.toThrow();

        const clearedState = JSON.parse(fs.readFileSync(adapterStatePath, 'utf8')) as Record<string, unknown>;
        clearedState.failGetFileContent = false;
        fs.writeFileSync(adapterStatePath, JSON.stringify(clearedState));

        const recovered = await provider.getUploadedFileContent({
            changeId: 'cl-alpha',
            changeNumber: 0,
            revisionId: remoteMissingSha,
            filePath: 'retry.txt',
        });
        expect(new TextDecoder().decode(recovered)).toBe('Recovered content');

        // JjViewFsService resolves uploaded URIs for string change IDs with changeNumber: 0
        host.workspace.addFolder(Uri.file(testRepo.path));
        const outputChannel = createMockLogOutputChannel({ appendLine: () => {} });
        const repoManager = new JjRepositoryManager(registry, outputChannel, host);
        try {
            const managedRepo = await repoManager.maybeRegisterRepositoryContainingUri(Uri.file(testRepo.path));
            await managedRepo?.codeForge?.detectActiveProvider();

            const fsService = new JjViewFsService(repoManager);
            const uploadedUri = createUploadedFileUri(testRepo.path, 'docs/readme.txt', {
                changeId: 'cl-alpha',
                commitId: remoteMissingSha,
                remoteRevision: remoteMissingSha,
                changeNumber: 0,
            });
            const fsBytes = await fsService.readFile(uploadedUri);
            expect(new TextDecoder().decode(fsBytes)).toBe('Hello from custom adapter\n');
        } finally {
            await repoManager.dispose();
        }
    });

    test('computes branch-scoped contentSynced for custom CLI adapter with uploadModel branch-stack', async () => {
        testRepo.new(['root()'], 'base 1');
        testRepo.writeFile('base.txt', 'v1\n');
        const base1Sha = testRepo.getCommitId('@');
        testRepo.bookmark('main', base1Sha);

        testRepo.new([base1Sha], 'Branch commit 1');
        testRepo.writeFile('c1.ts', 'export const c1 = 1;\n');
        const c1Orig = testRepo.getChangeAndCommitId('@');

        testRepo.new([c1Orig.commitId], 'Branch commit 2');
        testRepo.writeFile('c2.ts', 'export const c2 = 2;\n');
        const c2Orig = testRepo.getChangeAndCommitId('@');
        const uploadedHeadSha = c2Orig.commitId;

        testRepo.new([base1Sha], 'upstream advance');
        testRepo.writeFile('upstream.ts', 'export const up = true;\n');
        const base2Sha = testRepo.getCommitId('@');
        testRepo.bookmarkMove('main', base2Sha);

        testRepo.rebase({ source: c1Orig.changeId, destination: base2Sha });
        const [rebasedC2] = await jjService.getLog({ revision: c2Orig.changeId, limit: 1, omitChanges: false });

        fs.writeFileSync(
            adapterStatePath,
            JSON.stringify({
                uploadModel: 'branch-stack',
                [rebasedC2.commit_id]: {
                    changeId: rebasedC2.change_id,
                    info: {
                        id: 'cl-branch',
                        number: 55,
                        url: 'https://review.example.com/cl-branch',
                        status: 'NEW',
                        currentRevision: uploadedHeadSha,
                        remoteBaseRevision: base1Sha,
                        remoteParents: [c1Orig.commitId],
                        parentSynced: false,
                    },
                },
            }),
        );

        await codeForgeService.detectActiveProvider(true);
        await codeForgeService.ensureFreshStatuses([
            {
                commitId: rebasedC2.commit_id,
                changeId: rebasedC2.change_id,
                description: rebasedC2.description,
                bookmarks: [],
                parents: rebasedC2.parents,
                changes: rebasedC2.changes,
            },
        ]);

        const provider = codeForgeService.activeProvider as CustomCliForgeProvider;
        const info = provider.getCachedChangeInfo(
            rebasedC2.change_id,
            rebasedC2.description,
            undefined,
            rebasedC2.commit_id,
        );
        expect(info?.contentSynced).toBe(true);
        expect(info?.synced).toBe(false);
    });

    test('gates prepareStackedChanges and syncStackedChanges on supportsStackSync, supports bookmark cache lookup, and resets metadata when detect returns false', async () => {
        await codeForgeService.detectActiveProvider(true);
        const provider = codeForgeService.activeProvider as CustomCliForgeProvider;
        expect(provider.prepareStackedChanges).toBeUndefined();
        expect(provider.syncStackedChanges).toBeUndefined();

        // Enable branch-stack + supportsStackSync
        const ids = await buildGraph(testRepo, [
            {
                label: 'commitA',
                description: 'stack commit 1',
                files: { 'a.txt': 'a\n' },
                bookmarks: ['feat-a'],
            },
            {
                label: 'commitB',
                parents: ['commitA'],
                description: 'stack commit 2',
                files: { 'b.txt': 'b\n' },
                bookmarks: ['feat-b'],
            },
        ]);

        fs.writeFileSync(
            adapterStatePath,
            JSON.stringify({
                uploadModel: 'branch-stack',
                supportsStackSync: true,
                [ids.commitA.commitId]: {
                    changeId: ids.commitA.changeId,
                    info: {
                        id: 'PR_node_1',
                        number: 100,
                        url: 'https://review.example.com/org/repo/pull/100',
                        status: 'NEW',
                        currentRevision: ids.commitA.commitId,
                        remoteBaseRefName: 'main',
                        remoteParents: [],
                        contentSynced: true,
                        parentSynced: true,
                        synced: true,
                    },
                },
            }),
        );

        await codeForgeService.detectActiveProvider(true);
        expect(provider.prepareStackedChanges).toBeDefined();
        expect(provider.syncStackedChanges).toBeDefined();

        const stackNodes = [
            {
                commitId: ids.commitA.commitId,
                changeId: ids.commitA.changeId,
                description: 'stack commit 1',
                bookmark: 'feat-a',
            },
            {
                commitId: ids.commitB.commitId,
                changeId: ids.commitB.changeId,
                description: 'stack commit 2',
                bookmark: 'feat-b',
            },
        ];

        await provider.prepareStackedChanges?.(stackNodes);
        const syncResult = await provider.syncStackedChanges?.(stackNodes);
        expect(syncResult?.created).toHaveLength(2);
        expect(syncResult?.created[1]?.base).toBe('feat-a');

        // Verify remoteBaseRefName and bookmark-keyed cache lookup across changeId change
        await codeForgeService.ensureFreshStatuses([
            {
                commitId: ids.commitA.commitId,
                changeId: ids.commitA.changeId,
                bookmarks: ['feat-a'],
            },
        ]);
        const byBookmark = provider.getCachedChangeInfo('other-change-id', undefined, ['feat-a'], ids.commitA.commitId);
        expect(byBookmark?.number).toBe(100);
        expect(byBookmark?.remoteBaseRefName).toBe('main');

        // Verify detect -> false resets metadata and disables stack sync
        fs.writeFileSync(adapterStatePath, JSON.stringify({ detected: false }));
        const stillDetected = await provider.detect(testRepo.path);
        expect(stillDetected).toBe(false);
        expect(provider.id).toBe('custom');
        expect(provider.prepareStackedChanges).toBeUndefined();
        expect(provider.syncStackedChanges).toBeUndefined();
    });
});
