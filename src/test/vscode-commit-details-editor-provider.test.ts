/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as vscode from 'vscode';

vi.mock('vscode', async () => {
    const { createVscodeMock } = await import('./vscode-mock');
    return createVscodeMock();
});

import { CodeForgeRegistry } from '../core/code-forge-registry';
import {
    type CommitDetailsHostToWebviewMessage,
    CommitDetailsHostToWebviewMessageSchema,
    type CommitDetailsPayload,
    CommitDetailsToHostMessageSchema,
} from '../core/host/ipc/commit-details-schemas';
import type { RpcReceiverHandlers } from '../core/host/webview-rpc-dispatcher';
import { JjRepositoryManager } from '../core/jj-repository-manager';
import { createCommitDetailsUri, Uri } from '../core/uri-utils';
import {
    JjCommitDocument,
    VsCodeCommitDetailsEditorProvider,
} from '../vscode/providers/vscode-commit-details-editor-provider';
import { safeJsonStringify } from '../vscode/vscode-webview-html';
import { FakeHostEnvironment } from './fake-host-environment';
import { createMockWebviewClient } from './mock-webview-client';
import { buildGraph, TestRepo } from './test-repo';
import { createMock, createMockLogOutputChannel } from './test-utils';

function createCommitDetailsClient(handlers?: Partial<RpcReceiverHandlers<CommitDetailsHostToWebviewMessage, 'type'>>) {
    const receivedUpdates: CommitDetailsPayload[] = [];
    const client = createMockWebviewClient({
        toHostSchema: CommitDetailsToHostMessageSchema,
        hostToWebviewSchema: CommitDetailsHostToWebviewMessageSchema,
        handlers: {
            update: (payload) => {
                receivedUpdates.push(payload);
            },
            ...handlers,
        },
    });

    return {
        ...client,
        receivedUpdates,
    };
}

describe('VsCodeCommitDetailsEditorProvider Unit & Concurrency Tests', () => {
    let testRepo: TestRepo;
    let testRepo2: TestRepo | undefined;
    let repositoryManager: JjRepositoryManager;
    let fakeHost: FakeHostEnvironment;
    let provider: VsCodeCommitDetailsEditorProvider;
    let extensionContext: vscode.ExtensionContext;

    beforeEach(async () => {
        vi.clearAllMocks();
        testRepo = new TestRepo();
        testRepo.init();
        testRepo.writeFile('file.txt', 'initial content\n');
        testRepo.describe('initial commit');

        fakeHost = new FakeHostEnvironment();
        fakeHost.workspace.addFolder(Uri.file(testRepo.path));

        const registry = new CodeForgeRegistry();
        const outputChannel = createMockLogOutputChannel({
            appendLine: () => {},
        });

        repositoryManager = new JjRepositoryManager(registry, outputChannel, fakeHost);
        await repositoryManager.maybeRegisterRepositoryContainingUri(Uri.file(testRepo.path));

        extensionContext = createMock<vscode.ExtensionContext>({
            subscriptions: [],
        });

        provider = new VsCodeCommitDetailsEditorProvider(
            Uri.file('/extension/path'),
            repositoryManager,
            extensionContext,
        );
    });

    afterEach(async () => {
        provider.dispose();
        await repositoryManager.dispose();
        testRepo.dispose();
        testRepo2?.dispose();
        testRepo2 = undefined;
    });

    test('switching/reopening tabs preserves controller lifecycle and delivers commit details to new webview', async () => {
        const changeId = testRepo.getChangeId('@');
        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId,
            title: `Commit: ${changeId}`,
        });
        const document = new JjCommitDocument(docUri, changeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        // 1. First tab opens and loads details
        const client1 = createCommitDetailsClient();
        await provider.resolveCustomEditor(document, client1.panel, cancellationToken);
        await client1.sender.webviewLoaded();

        // Verify client1 received the commit update
        expect(client1.receivedUpdates.length).toBeGreaterThanOrEqual(1);

        // 2. User switches commits or re-opens commit -> second tab opens for the same commit
        const client2 = createCommitDetailsClient();
        const resolvePromise = provider.resolveCustomEditor(document, client2.panel, cancellationToken);

        // 3. The first tab is closed (e.g. by closeOtherCommitDetailsTabs or user closing tab)
        client1.dispose();

        await resolvePromise;

        // 4. Client 2 finishes rendering HTML and sends webviewLoaded
        await client2.sender.webviewLoaded();

        // 5. Check if client2 receives the commit details payload
        expect(client2.receivedUpdates.length).toBeGreaterThanOrEqual(1);
        expect(client2.receivedUpdates[0]).toEqual(
            expect.objectContaining({
                changeId,
            }),
        );
    });

    test('concurrent refresh during custom editor resolution does not dispose the webview panel', async () => {
        const changeId = testRepo.getChangeId('@');
        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId,
            title: `Commit: ${changeId}`,
        });
        const document = new JjCommitDocument(docUri, changeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        const client = createCommitDetailsClient();
        const disposeSpy = vi.spyOn(client.panel, 'dispose');
        const resolvePromise = provider.resolveCustomEditor(document, client.panel, cancellationToken);

        // Concurrent background refresh occurs while load() is in flight
        await provider.refresh();

        await resolvePromise;

        // Panel should NOT have been disposed
        expect(disposeSpy).not.toHaveBeenCalled();

        await client.sender.webviewLoaded();
        expect(client.receivedUpdates.length).toBeGreaterThanOrEqual(1);
    });

    test('isolates controllers across different repository roots in multi-root workspaces', async () => {
        testRepo2 = new TestRepo();
        testRepo2.init();
        testRepo2.writeFile('file2.txt', 'repo2 content\n');
        testRepo2.describe('repo2 commit');

        fakeHost.workspace.addFolder(Uri.file(testRepo2.path));
        await repositoryManager.maybeRegisterRepositoryContainingUri(Uri.file(testRepo2.path));

        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        // Use '@' for both repos
        const doc1 = new JjCommitDocument(
            createCommitDetailsUri({ repoRoot: testRepo.path, changeId: '@', title: 'Commit: @' }),
            '@',
            Uri.file(testRepo.path),
        );
        const doc2 = new JjCommitDocument(
            createCommitDetailsUri({ repoRoot: testRepo2.path, changeId: '@', title: 'Commit: @' }),
            '@',
            Uri.file(testRepo2.path),
        );

        const client1 = createCommitDetailsClient();
        const client2 = createCommitDetailsClient();

        await provider.resolveCustomEditor(doc1, client1.panel, cancellationToken);
        await provider.resolveCustomEditor(doc2, client2.panel, cancellationToken);

        const controller1 = provider.getController('@', Uri.file(testRepo.path));
        const controller2 = provider.getController('@', Uri.file(testRepo2.path));

        expect(controller1).toBeDefined();
        expect(controller2).toBeDefined();
        expect(controller1).not.toBe(controller2);
        expect(controller1?.repo?.rootUri.fsPath).toBeSameFsPath(testRepo.path);
        expect(controller2?.repo?.rootUri.fsPath).toBeSameFsPath(testRepo2.path);

        client1.dispose();
        client2.dispose();
    });

    test('refresh() reloads all open controllers and pushes updated repository state to webviews', async () => {
        testRepo.writeFile('file1.txt', 'commit 1 content\n');
        testRepo.describe('commit 1');
        const changeId1 = testRepo.getChangeId('@');

        testRepo.new(['@'], 'commit 2');
        testRepo.writeFile('file2.txt', 'commit 2 content\n');
        const changeId2 = testRepo.getChangeId('@');

        const repoRoot = Uri.file(testRepo.path);
        const cancellationToken = createMock<vscode.CancellationToken>({ isCancellationRequested: false });

        const doc1 = new JjCommitDocument(
            createCommitDetailsUri({ repoRoot: testRepo.path, changeId: changeId1, title: `Commit: ${changeId1}` }),
            changeId1,
            repoRoot,
        );
        const doc2 = new JjCommitDocument(
            createCommitDetailsUri({ repoRoot: testRepo.path, changeId: changeId2, title: `Commit: ${changeId2}` }),
            changeId2,
            repoRoot,
        );

        const client1 = createCommitDetailsClient();
        const client2 = createCommitDetailsClient();

        await provider.resolveCustomEditor(doc1, client1.panel, cancellationToken);
        await provider.resolveCustomEditor(doc2, client2.panel, cancellationToken);

        // Initial webview handshake via typed RPC sender
        await client1.sender.webviewLoaded();
        await client2.sender.webviewLoaded();

        expect(client1.receivedUpdates[0]).toEqual(
            expect.objectContaining({
                changeId: changeId1,
                description: 'commit 1',
            }),
        );
        expect(client2.receivedUpdates[0]).toEqual(
            expect.objectContaining({
                changeId: changeId2,
                description: 'commit 2',
            }),
        );

        // 1. Modify both commits externally in Jujutsu
        testRepo.describe('commit 1 updated description', changeId1);
        testRepo.describe('commit 2 updated description', changeId2);

        // 2. Trigger provider.refresh()
        await provider.refresh();

        // 3. Verify both webviews received the updated state via RPC receiver
        expect(client1.receivedUpdates.length).toBeGreaterThanOrEqual(2);
        expect(client2.receivedUpdates.length).toBeGreaterThanOrEqual(2);

        const client1Latest = client1.receivedUpdates[client1.receivedUpdates.length - 1];
        const client2Latest = client2.receivedUpdates[client2.receivedUpdates.length - 1];

        expect(client1Latest).toEqual(
            expect.objectContaining({
                changeId: changeId1,
                description: 'commit 1 updated description',
            }),
        );
        expect(client2Latest).toEqual(
            expect.objectContaining({
                changeId: changeId2,
                description: 'commit 2 updated description',
            }),
        );

        client1.dispose();
        client2.dispose();
    });

    test('resolveCustomEditor inlines cached commit metadata directly into webview HTML and renders SSR DOM', async () => {
        const changeId = testRepo.getChangeId('@');
        testRepo.writeFile('preview.txt', 'preview content');
        testRepo.describe('preview commit');

        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId,
            title: `Commit: ${changeId}`,
        });
        const document = new JjCommitDocument(docUri, changeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        const warnSpy = vi.spyOn(repositoryManager.outputChannel, 'warn');
        const errorSpy = vi.spyOn(repositoryManager.outputChannel, 'error');

        const client = createCommitDetailsClient();
        await provider.resolveCustomEditor(document, client.panel, cancellationToken);

        // SSR MUST complete successfully without any warnings or errors
        expect(warnSpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();

        // 1. Embedded JSON island for client hydration
        expect(client.panel.webview.html).toContain('id="__INITIAL_STATE__"');

        // 2. Inlined critical base CSS in <head>
        expect(client.panel.webview.html).toContain('--vscode-editor-background');

        // 3. Strict verification: <div id="root"> MUST contain the rendered SSR HTML
        const rootStart = client.panel.webview.html.indexOf('<div id="root">');
        const stateStart = client.panel.webview.html.indexOf('<script type="application/json" id="__INITIAL_STATE__"');
        expect(rootStart).toBeGreaterThanOrEqual(0);
        expect(stateStart).toBeGreaterThan(rootStart);

        const rootBlock = client.panel.webview.html.substring(rootStart, stateStart);
        expect(rootBlock).toContain('commit-details-container');
        expect(rootBlock).toContain('preview commit');
        expect(rootBlock).toContain(changeId);

        client.dispose();
    });

    test('resolveCustomEditor falls back gracefully to client rendering if SSR throws an error', async () => {
        const changeId = testRepo.getChangeId('@');
        testRepo.writeFile('fallback.txt', 'fallback content');
        testRepo.describe('fallback commit');

        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId,
            title: `Commit: ${changeId}`,
        });
        const document = new JjCommitDocument(docUri, changeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        const failingProvider = new VsCodeCommitDetailsEditorProvider(
            Uri.file('/extension/path'),
            repositoryManager,
            extensionContext,
            () => {
                throw new Error('Simulated SSR explosion');
            },
        );
        const warnSpy = vi.spyOn(repositoryManager.outputChannel, 'warn');

        const client = createCommitDetailsClient();
        await failingProvider.resolveCustomEditor(document, client.panel, cancellationToken);

        // Warning must be logged to outputChannel
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining(`SSR failed for ${changeId}: Error: Simulated SSR explosion`),
        );

        // Root div must be empty, but document must still have valid HTML and __INITIAL_STATE__
        const rootMatch = client.panel.webview.html.match(/<div id="root">([\s\S]*?)<\/div>/);
        expect(rootMatch).not.toBeNull();
        expect(rootMatch?.[1]).toBe('');
        expect(client.panel.webview.html).toContain('id="__INITIAL_STATE__"');
        expect(client.panel.webview.html).toContain('fallback commit');

        client.dispose();
        failingProvider.dispose();
    });

    test('revertCustomDocument resets draft description on the controller', async () => {
        const changeId = testRepo.getChangeId('@');
        testRepo.writeFile('revert.txt', 'revert content');
        testRepo.describe('persisted desc');

        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId,
            title: `Commit: ${changeId}`,
        });
        const document = new JjCommitDocument(docUri, changeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        const client = createCommitDetailsClient();
        await provider.resolveCustomEditor(document, client.panel, cancellationToken);
        const controller = provider.getController(changeId, repoRoot);
        expect(controller).toBeDefined();

        controller?.updateDraft('edited draft desc');
        expect(controller?.draftDescription).toBe('edited draft desc');

        await provider.revertCustomDocument(document, cancellationToken);
        expect(controller?.draftDescription).toBe('persisted desc');

        client.dispose();
    });

    test('safeJsonStringify escapes HTML special characters, slashes, ampersands, and unicode line separators', () => {
        const payload = {
            message: '</script><script>alert("XSS & danger")</script>',
            url: 'https://example.com/foo/bar',
            ampersand: 'A & B',
            lineSeparators: 'line1\u2028line2\u2029line3',
        };

        const json = safeJsonStringify(payload);
        expect(json).not.toContain('<');
        expect(json).not.toContain('>');
        expect(json).not.toContain('</script>');
        expect(json).toContain('\\u003c');
        expect(json).toContain('\\u003e');
        expect(json).toContain('\\u002f');
        expect(json).toContain('\\u0026');
        expect(json).toContain('\\u2028');
        expect(json).toContain('\\u2029');
    });

    test('resolveCustomEditor disposes panel if commit does not exist', async () => {
        const nonExistentChangeId = 'nonexistentchangeid999999';
        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId: nonExistentChangeId,
            title: `Commit: ${nonExistentChangeId}`,
        });
        const document = new JjCommitDocument(docUri, nonExistentChangeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        const client = createCommitDetailsClient();
        const disposeSpy = vi.spyOn(client.panel, 'dispose');

        await provider.resolveCustomEditor(document, client.panel, cancellationToken);

        await vi.waitFor(() => expect(disposeSpy).toHaveBeenCalled(), { timeout: 2000 });
        client.dispose();
    });

    test('panel is disposed when open commit is abandoned and provider is refreshed', async () => {
        testRepo.writeFile('abandon-target.txt', 'content\n');
        testRepo.describe('to be abandoned');
        const changeId = testRepo.getChangeId('@');
        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId,
            title: `Commit: ${changeId}`,
        });
        const document = new JjCommitDocument(docUri, changeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        const client = createCommitDetailsClient();
        const disposeSpy = vi.spyOn(client.panel, 'dispose');

        await provider.resolveCustomEditor(document, client.panel, cancellationToken);
        await client.sender.webviewLoaded();

        expect(disposeSpy).not.toHaveBeenCalled();

        // Abandon commit externally in Jujutsu
        testRepo.abandon(changeId);

        // Refresh provider
        await provider.refresh();

        await vi.waitFor(() => expect(disposeSpy).toHaveBeenCalled(), { timeout: 2000 });
        client.dispose();
    });

    test('saveCustomDocument persists commit description to real repository', async () => {
        const changeId = testRepo.getChangeId('@');
        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId,
            title: `Commit: ${changeId}`,
        });
        const document = new JjCommitDocument(docUri, changeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        const client = createCommitDetailsClient();
        await provider.resolveCustomEditor(document, client.panel, cancellationToken);
        await client.sender.webviewLoaded();

        const controller = provider.getController(changeId, repoRoot);
        expect(controller).toBeDefined();

        controller?.updateDraft('saved through saveCustomDocument');
        await provider.saveCustomDocument(document, cancellationToken);

        expect(controller?.draftDescription).toBe('saved through saveCustomDocument');
        expect(controller?.persistedDescription).toBe('saved through saveCustomDocument');
        expect(testRepo.log()).toContain('saved through saveCustomDocument');

        client.dispose();
    });

    test('saveCustomDocument preserves in-flight edits made while saving and fires onDidChangeCustomDocument', async () => {
        const changeId = testRepo.getChangeId('@');
        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId,
            title: `Commit: ${changeId}`,
        });
        const document = new JjCommitDocument(docUri, changeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        const client = createCommitDetailsClient();
        await provider.resolveCustomEditor(document, client.panel, cancellationToken);
        await client.sender.webviewLoaded();

        const controller = provider.getController(changeId, repoRoot);
        expect(controller).toBeDefined();

        const editListener = vi.fn();
        const sub = provider.onDidChangeCustomDocument(editListener);

        controller?.updateDraft('first draft');

        // Start save
        const savePromise = provider.saveCustomDocument(document, cancellationToken);

        // While saving is in flight, user types more via webview RPC
        await client.sender.descriptionChanged({
            description: 'first draft + concurrent typing',
        });

        await savePromise;

        // Verify draft was NOT wiped out
        expect(controller?.draftDescription).toBe('first draft + concurrent typing');
        expect(controller?.persistedDescription).toBe('first draft');
        expect(testRepo.log()).toContain('first draft');

        // Allow microtask to fire
        await new Promise<void>((resolve) => {
            queueMicrotask(resolve);
        });

        // onDidChangeCustomDocument must have fired so VS Code knows the document remains dirty
        expect(editListener).toHaveBeenCalledWith(
            expect.objectContaining({
                document,
                label: 'Edit Description',
            }),
        );

        sub.dispose();
        client.dispose();
    });

    test('concurrent saveCustomDocument calls are serialized safely without collisions', async () => {
        const changeId = testRepo.getChangeId('@');
        const repoRoot = Uri.file(testRepo.path);
        const docUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId,
            title: `Commit: ${changeId}`,
        });
        const document = new JjCommitDocument(docUri, changeId, repoRoot);
        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });

        const client = createCommitDetailsClient();
        await provider.resolveCustomEditor(document, client.panel, cancellationToken);
        await client.sender.webviewLoaded();

        const controller = provider.getController(changeId, repoRoot);
        expect(controller).toBeDefined();

        controller?.updateDraft('step 1');
        const p1 = provider.saveCustomDocument(document, cancellationToken);

        controller?.updateDraft('step 2');
        const p2 = provider.saveCustomDocument(document, cancellationToken);

        await Promise.all([p1, p2]);

        expect(controller?.draftDescription).toBe('step 2');
        expect(controller?.persistedDescription).toBe('step 2');
        expect(testRepo.log()).toContain('step 2');

        client.dispose();
    });

    test('openDiff honors editableMutableDiffs setting for mutable non-WC commits while keeping WC as file://', async () => {
        const ids = await buildGraph(testRepo, [
            { label: 'parent', description: 'mutable parent', files: { 'parent.txt': 'p1\n' } },
            { label: 'wc', description: 'working copy', parents: ['parent'], files: { 'wc.txt': 'w1\n' } },
        ]);

        const cancellationToken = createMock<vscode.CancellationToken>({
            isCancellationRequested: false,
        });
        const parentDocUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId: ids.parent.changeId,
            title: `Commit: ${ids.parent.changeId}`,
        });
        const parentDoc = new JjCommitDocument(parentDocUri, ids.parent.changeId, Uri.file(testRepo.path));
        const parentClient = createCommitDetailsClient();

        const wcDocUri = createCommitDetailsUri({
            repoRoot: testRepo.path,
            changeId: ids.wc.changeId,
            title: `Commit: ${ids.wc.changeId}`,
        });
        const wcDoc = new JjCommitDocument(wcDocUri, ids.wc.changeId, Uri.file(testRepo.path));
        const wcClient = createCommitDetailsClient();

        const execSpy = vi.mocked(vscode.commands.executeCommand);
        execSpy.mockClear();

        await fakeHost.config.update('editableMutableDiffs', false);
        await provider.resolveCustomEditor(parentDoc, parentClient.panel, cancellationToken);
        await parentClient.sender.webviewLoaded();

        await parentClient.sender.openDiff({
            file: { path: 'parent.txt', status: 'modified' },
            changeId: ids.parent.changeId,
            isImmutable: false,
        });
        expect(execSpy).toHaveBeenCalledTimes(1);
        const call0Right = execSpy.mock.calls[0]?.[2];
        expect(Uri.isUri(call0Right) ? call0Right.scheme : undefined).toBe('jj-view');

        await fakeHost.config.update('editableMutableDiffs', true);
        await parentClient.sender.openDiff({
            file: { path: 'parent.txt', status: 'modified' },
            changeId: ids.parent.changeId,
            isImmutable: false,
        });
        expect(execSpy).toHaveBeenCalledTimes(2);
        const call1Right = execSpy.mock.calls[1]?.[2];
        expect(Uri.isUri(call1Right) ? call1Right.scheme : undefined).toBe('jj-edit');

        // Working copy always stays file:// even when editableMutableDiffs is false
        await fakeHost.config.update('editableMutableDiffs', false);
        await provider.resolveCustomEditor(wcDoc, wcClient.panel, cancellationToken);
        await wcClient.sender.webviewLoaded();
        await wcClient.sender.openDiff({
            file: { path: 'wc.txt', status: 'added' },
            changeId: ids.wc.changeId,
            isImmutable: false,
        });
        expect(execSpy).toHaveBeenCalledTimes(3);
        const call2Right = execSpy.mock.calls[2]?.[2];
        expect(Uri.isUri(call2Right) ? call2Right.scheme : undefined).toBe('file');

        parentClient.dispose();
        wcClient.dispose();
    });

    test('refresh({ repo }) reloads only controllers belonging to the target repository (#575)', async () => {
        testRepo.writeFile('a.txt', 'a\n');
        testRepo.describe('repo1 commit');
        const changeId1 = testRepo.getChangeId('@');

        testRepo2 = new TestRepo();
        testRepo2.init();
        testRepo2.writeFile('b.txt', 'b\n');
        testRepo2.describe('repo2 commit');
        const changeId2 = testRepo2.getChangeId('@');

        fakeHost.workspace.addFolder(Uri.file(testRepo2.path));
        const repo1 = repositoryManager.getRepositoryForUri(Uri.file(testRepo.path));
        const repo2 = await repositoryManager.maybeRegisterRepositoryContainingUri(Uri.file(testRepo2.path));
        expect(repo1).toBeDefined();
        expect(repo2).toBeDefined();
        if (!repo1 || !repo2) {
            return;
        }
        await repo2.watcher.dispose();
        await repo2.activeRefresh;

        const cancellationToken = createMock<vscode.CancellationToken>({ isCancellationRequested: false });
        const doc1 = new JjCommitDocument(
            createCommitDetailsUri({ repoRoot: testRepo.path, changeId: changeId1, title: `Commit: ${changeId1}` }),
            changeId1,
            Uri.file(testRepo.path),
        );
        const doc2 = new JjCommitDocument(
            createCommitDetailsUri({ repoRoot: testRepo2.path, changeId: changeId2, title: `Commit: ${changeId2}` }),
            changeId2,
            Uri.file(testRepo2.path),
        );
        const client1 = createCommitDetailsClient();
        const client2 = createCommitDetailsClient();
        try {
            await provider.resolveCustomEditor(doc1, client1.panel, cancellationToken);
            await provider.resolveCustomEditor(doc2, client2.panel, cancellationToken);
            await client1.sender.webviewLoaded();
            await client2.sender.webviewLoaded();

            const controller2 = provider.getController(changeId2, Uri.file(testRepo2.path));
            expect(controller2).toBeDefined();
            if (!controller2) {
                return;
            }
            const load2Spy = vi.spyOn(controller2, 'load');

            testRepo.describe('repo1 updated', changeId1);
            testRepo2.describe('repo2 updated', changeId2);

            // Explicit { repo: undefined } refreshes zero controllers
            await provider.refresh({ clearCache: false, repo: undefined });
            expect(load2Spy).not.toHaveBeenCalled();

            // Scoped refresh updates only repo1
            await provider.refresh({ clearCache: false, repo: repo1 });
            expect(client1.receivedUpdates[client1.receivedUpdates.length - 1]).toEqual(
                expect.objectContaining({ changeId: changeId1, description: 'repo1 updated' }),
            );
            expect(load2Spy).not.toHaveBeenCalled();

            // Unscoped refresh updates all open controllers including repo2
            await provider.refresh({ clearCache: false });
            expect(load2Spy).toHaveBeenCalledTimes(1);
            expect(client2.receivedUpdates[client2.receivedUpdates.length - 1]).toEqual(
                expect.objectContaining({ changeId: changeId2, description: 'repo2 updated' }),
            );
        } finally {
            client1.dispose();
            client2.dispose();
        }
    });
});
