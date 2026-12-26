/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { createDiffUris, createRepoFileUri, createRevisionUri, Uri } from '../core/uri-utils';
import { closeTabsForUri, VsCodeHostDocuments, VsCodeHostNavigation } from '../vscode/vscode-host-environment';
import { createMock } from './test-utils';

const { mockNotebookDocuments, mockTabGroupsAll, mockEmitters } = vi.hoisted(() => ({
    mockNotebookDocuments: { value: [] as vscode.NotebookDocument[] },
    mockTabGroupsAll: { value: [] as vscode.TabGroup[] },
    mockEmitters: {
        saveNotebook: undefined as ((doc: vscode.NotebookDocument) => void) | undefined,
        saveText: undefined as ((doc: vscode.TextDocument) => void) | undefined,
        activeNotebook: undefined as ((editor: vscode.NotebookEditor | undefined) => void) | undefined,
    },
}));

vi.mock('vscode', async () => {
    const { createVscodeMock } = await import('./vscode-mock');
    const mock = createVscodeMock();
    const workspace = mock.workspace as Record<string, unknown>;
    const windowObj = mock.window as { tabGroups: Record<string, unknown> };
    const emitters = mock._emitters as {
        onDidSaveNotebookDocument: { fire: (doc: vscode.NotebookDocument) => void };
        onDidSaveTextDocument: { fire: (doc: vscode.TextDocument) => void };
        onDidChangeActiveNotebookEditor: { fire: (editor: vscode.NotebookEditor | undefined) => void };
    };
    Object.defineProperty(workspace, 'notebookDocuments', {
        configurable: true,
        get: () => mockNotebookDocuments.value,
    });
    Object.defineProperty(windowObj.tabGroups, 'all', {
        configurable: true,
        get: () => mockTabGroupsAll.value,
    });
    mockEmitters.saveNotebook = (doc) => emitters.onDidSaveNotebookDocument.fire(doc);
    mockEmitters.saveText = (doc) => emitters.onDidSaveTextDocument.fire(doc);
    mockEmitters.activeNotebook = (editor) => emitters.onDidChangeActiveNotebookEditor.fire(editor);
    return mock;
});

describe('VsCodeHostNavigation.openMultiDiff', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('passes matching URI paths to vscode.changes for modified working-copy files and distinct paths for genuine renames', async () => {
        const nav = new VsCodeHostNavigation();
        const root = '/tmp/parent/subrepo';

        const modifiedUris = createDiffUris({ path: 'cli/src/cli_util.rs', status: 'modified' }, 'wc123', root, {
            editable: true,
            workingCopyChangeId: 'wc123',
        });
        const renamedUris = createDiffUris(
            { path: 'new_name.txt', oldPath: 'old_name.txt', status: 'renamed' },
            'wc123',
            root,
            {
                editable: true,
                workingCopyChangeId: 'wc123',
            },
        );

        await nav.openMultiDiff('wc123: modify and rename', [
            {
                leftUri: modifiedUris.leftUri,
                rightUri: modifiedUris.rightUri,
                label: 'cli/src/cli_util.rs',
                status: 'modified',
            },
            {
                leftUri: renamedUris.leftUri,
                rightUri: renamedUris.rightUri,
                label: 'new_name.txt',
                oldLabel: 'old_name.txt',
                status: 'renamed',
            },
        ]);

        const executeCommandMock = vi.mocked(vscode.commands.executeCommand);
        expect(executeCommandMock).toHaveBeenCalledTimes(1);
        const [commandId, title, changes] = executeCommandMock.mock.calls[0] as [
            string,
            string,
            Array<[Uri, Uri, Uri]>,
        ];
        expect(commandId).toBe('vscode.changes');
        expect(title).toBe('wc123: modify and rename');
        expect(changes).toHaveLength(2);

        const [modLabelUri, modLeftUri, modRightUri] = changes[0];
        expect(modLabelUri.toString()).toBe(modRightUri.toString());
        expect(modLeftUri.scheme).toBe('jj-view');
        expect(modRightUri.scheme).toBe('file');
        expect(modLeftUri.path).toBe(modRightUri.path);

        const [renLabelUri, renLeftUri, renRightUri] = changes[1];
        expect(renLabelUri.toString()).toBe(renRightUri.toString());
        expect(renLeftUri.scheme).toBe('jj-view');
        expect(renRightUri.scheme).toBe('file');
        expect(renLeftUri.path).not.toBe(renRightUri.path);
        expect(renLeftUri.path).toBe('/tmp/parent/subrepo/old_name.txt');
        expect(renRightUri.path).toBe('/tmp/parent/subrepo/new_name.txt');
    });

    it('maps added and deleted entries with undefined absent sides and preserves pairs for modified, renamed, copied, and omitted status (#732)', async () => {
        const nav = new VsCodeHostNavigation();
        const root = '/tmp/repo';

        const wcAdded = createDiffUris({ path: 'added.ts', status: 'added' }, 'wc123', root, {
            editable: true,
            workingCopyChangeId: 'wc123',
            platform: 'linux',
        });
        const wcDeleted = createDiffUris({ path: 'mkdocs.yml', status: 'deleted' }, 'wc123', root, {
            editable: true,
            workingCopyChangeId: 'wc123',
            platform: 'linux',
        });
        const ancAdded = createDiffUris({ path: 'anc_added.ts', status: 'added' }, 'anc1', root, {
            editable: true,
            workingCopyChangeId: 'wc123',
            platform: 'linux',
        });
        const ancDeleted = createDiffUris({ path: 'anc_deleted.yml', status: 'deleted' }, 'anc1', root, {
            editable: true,
            workingCopyChangeId: 'wc123',
            platform: 'linux',
        });
        const ancModified = createDiffUris({ path: 'anc_mod.ts', status: 'modified' }, 'anc1', root, {
            editable: true,
            workingCopyChangeId: 'wc123',
            platform: 'linux',
        });
        const ancRenamed = createDiffUris(
            { path: 'new_ren.ts', oldPath: 'old_ren.ts', status: 'renamed' },
            'anc1',
            root,
            { editable: true, workingCopyChangeId: 'wc123', platform: 'linux' },
        );
        const ancCopied = createDiffUris(
            { path: 'copy_dst.ts', oldPath: 'copy_src.ts', status: 'copied' },
            'anc1',
            root,
            { editable: true, workingCopyChangeId: 'wc123', platform: 'linux' },
        );
        const ancOmitted = createDiffUris({ path: 'omitted.ts', status: 'modified' }, 'anc1', root, {
            editable: true,
            workingCopyChangeId: 'wc123',
            platform: 'linux',
        });

        const noneAddedLeft = createRevisionUri(root, 'cmp_added.ts', 'none', 'linux');
        const cmpAddedRight = createRepoFileUri(root, 'cmp_added.ts', 'file', { platform: 'linux' });
        const cmpDeletedLeft = createRevisionUri(root, 'cmp_deleted.yml', 'base1', 'linux');
        const noneDeletedRight = createRevisionUri(root, 'cmp_deleted.yml', 'none', 'linux');

        await nav.openMultiDiff('all statuses', [
            { leftUri: wcAdded.leftUri, rightUri: wcAdded.rightUri, label: 'added.ts', status: 'added' },
            { leftUri: wcDeleted.leftUri, rightUri: wcDeleted.rightUri, label: 'mkdocs.yml', status: 'deleted' },
            { leftUri: ancAdded.leftUri, rightUri: ancAdded.rightUri, label: 'anc_added.ts', status: 'added' },
            { leftUri: ancDeleted.leftUri, rightUri: ancDeleted.rightUri, label: 'anc_deleted.yml', status: 'deleted' },
            { leftUri: ancModified.leftUri, rightUri: ancModified.rightUri, label: 'anc_mod.ts', status: 'modified' },
            {
                leftUri: ancRenamed.leftUri,
                rightUri: ancRenamed.rightUri,
                label: 'new_ren.ts',
                oldLabel: 'old_ren.ts',
                status: 'renamed',
            },
            {
                leftUri: ancCopied.leftUri,
                rightUri: ancCopied.rightUri,
                label: 'copy_dst.ts',
                oldLabel: 'copy_src.ts',
                status: 'copied',
            },
            { leftUri: ancOmitted.leftUri, rightUri: ancOmitted.rightUri, label: 'omitted.ts' },
            { leftUri: noneAddedLeft, rightUri: cmpAddedRight, label: 'cmp_added.ts', status: 'added' },
            { leftUri: cmpDeletedLeft, rightUri: noneDeletedRight, label: 'cmp_deleted.yml', status: 'deleted' },
        ]);

        const executeCommandMock = vi.mocked(vscode.commands.executeCommand);
        expect(executeCommandMock).toHaveBeenCalledTimes(1);
        const [commandId, title, changes] = executeCommandMock.mock.calls[0] as [
            string,
            string,
            Array<[Uri, Uri | undefined, Uri | undefined]>,
        ];
        expect(commandId).toBe('vscode.changes');
        expect(title).toBe('all statuses');
        expect(changes).toHaveLength(10);

        expect(changes[0]).toEqual([wcAdded.rightUri, undefined, wcAdded.rightUri]);
        expect(changes[1]).toEqual([wcDeleted.leftUri, wcDeleted.leftUri, undefined]);
        expect(changes[2]).toEqual([ancAdded.rightUri, undefined, ancAdded.rightUri]);
        expect(changes[3]).toEqual([ancDeleted.leftUri, ancDeleted.leftUri, undefined]);

        expect(changes[4]).toEqual([ancModified.rightUri, ancModified.leftUri, ancModified.rightUri]);
        expect(changes[4][1]?.path).toBe(changes[4][2]?.path);

        expect(changes[5]).toEqual([ancRenamed.rightUri, ancRenamed.leftUri, ancRenamed.rightUri]);
        expect(changes[5][1]?.path).not.toBe(changes[5][2]?.path);

        expect(changes[6]).toEqual([ancCopied.rightUri, ancCopied.leftUri, ancCopied.rightUri]);
        expect(changes[6][1]?.path).not.toBe(changes[6][2]?.path);

        expect(changes[7]).toEqual([ancOmitted.rightUri, ancOmitted.leftUri, ancOmitted.rightUri]);
        expect(changes[7][1]?.path).toBe(changes[7][2]?.path);

        // Compare-style revision=none sentinel URIs are also replaced with undefined
        expect(changes[8]).toEqual([cmpAddedRight, undefined, cmpAddedRight]);
        expect(changes[9]).toEqual([cmpDeletedLeft, cmpDeletedLeft, undefined]);
    });
});

describe('VsCodeHostEnvironment notebook support (#610)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockNotebookDocuments.value = [];
    });

    it('clears query params when constructing jj-merge-output URIs in openMergeEditor', async () => {
        const nav = new VsCodeHostNavigation();
        const nbUri = Uri.parse('jj-view:///repo/demo.ipynb?root=%2Frepo&base=rev1&side=right');
        await nav.openMergeEditor(nbUri);

        const executeCommandMock = vi.mocked(vscode.commands.executeCommand);
        expect(executeCommandMock).toHaveBeenCalledTimes(1);
        const [commandId, args] = executeCommandMock.mock.calls[0] as [
            string,
            { base: Uri; input1: { uri: Uri }; input2: { uri: Uri }; output: Uri },
        ];
        expect(commandId).toBe('_open.mergeEditor');
        expect(args.base.query).toBe('');
        expect(args.base.fragment).toContain('part=base');
        expect(args.base.fragment).toContain('root=');
        expect(args.input1.uri.query).toBe('');
        expect(args.input2.uri.query).toBe('');
        expect(args.output.scheme).toBe('file');
        expect(args.output.query).toBe('');

        // Also handle relative=1 .ipynb query URIs cleanly
        executeCommandMock.mockClear();
        const relNbUri = Uri.parse('jj-view:///demo.ipynb?root=%2Frepo&base=rev1&side=right&relative=1');
        await nav.openMergeEditor(relNbUri);
        const [, relArgs] = executeCommandMock.mock.calls[0] as [
            string,
            { base: Uri; input1: { uri: Uri }; input2: { uri: Uri }; output: Uri },
        ];
        expect(relArgs.base.query).toBe('');
        expect(relArgs.base.fragment).toContain('part=base');
        expect(relArgs.output.scheme).toBe('file');
    });

    it('includes TabInputNotebookDiff in getOpenDiffTabs and closes TabInputNotebook and TabInputNotebookDiff tabs', async () => {
        const nbLeft = Uri.parse('jj-view:///repo/demo.ipynb?root=%2Frepo&base=rev1&side=left');
        const nbRight = Uri.parse('jj-view:///repo/demo.ipynb?root=%2Frepo&base=rev1&side=right');
        const nbTab = createMock<vscode.Tab>({
            label: 'demo.ipynb',
            input: new vscode.TabInputNotebook(nbRight, 'jupyter-notebook'),
        });
        const nbDiffTab = createMock<vscode.Tab>({
            label: 'demo.ipynb (rev1)',
            input: new vscode.TabInputNotebookDiff(nbLeft, nbRight, 'jupyter-notebook'),
        });
        const textDiffTab = createMock<vscode.Tab>({
            label: 'app.ts (rev1)',
            input: new vscode.TabInputTextDiff(
                Uri.parse('jj-view:///repo/app.ts#root=%2Frepo&base=rev1&side=left'),
                Uri.parse('jj-view:///repo/app.ts#root=%2Frepo&base=rev1&side=right'),
            ),
        });

        const closeSpy = vi.mocked(vscode.window.tabGroups.close);
        const prevAll = mockTabGroupsAll.value;
        const docs = new VsCodeHostDocuments();
        try {
            mockTabGroupsAll.value = [createMock<vscode.TabGroup>({ tabs: [nbTab, nbDiffTab, textDiffTab] })];
            const openDiffTabs = docs.getOpenDiffTabs();
            expect(openDiffTabs).toHaveLength(2);
            expect(openDiffTabs.map((t) => t.modifiedUri.toString())).toContain(nbRight.toString());

            await closeTabsForUri(nbRight);
            expect(closeSpy).toHaveBeenCalledTimes(2);
            expect(closeSpy).toHaveBeenCalledWith(nbTab);
            expect(closeSpy).toHaveBeenCalledWith(nbDiffTab);

            // Matching TabInputNotebookDiff.original also closes the diff tab
            closeSpy.mockClear();
            await closeTabsForUri(nbLeft);
            expect(closeSpy).toHaveBeenCalledTimes(1);
            expect(closeSpy).toHaveBeenCalledWith(nbDiffTab);
        } finally {
            mockTabGroupsAll.value = prevAll;
            docs.dispose();
        }
    });

    it('forwards onDidChangeActiveNotebookEditor to onDidChangeActiveDocument until disposed', () => {
        const docs = new VsCodeHostDocuments();
        const events: Array<Uri | undefined> = [];
        const sub = docs.onDidChangeActiveDocument((uri) => {
            events.push(uri);
        });
        try {
            mockEmitters.activeNotebook?.(undefined);
            expect(events).toHaveLength(1);
            docs.dispose();
            mockEmitters.activeNotebook?.(undefined);
            expect(events).toHaveLength(1);
        } finally {
            sub.dispose();
            docs.dispose();
        }
    });

    it('saves dirty notebook documents in saveIfDirty, skips clean notebooks, and forwards onDidSaveNotebookDocument until disposed', async () => {
        const editNbUri = Uri.parse('jj-edit:///repo/demo.ipynb?root=%2Frepo&revision=rev1');
        const fileNbUri = Uri.file('/repo/live.ipynb');
        const cleanNbUri = Uri.file('/repo/clean.ipynb');
        const saveEditSpy = vi.fn().mockResolvedValue(true);
        const saveFileSpy = vi.fn().mockResolvedValue(true);
        const saveCleanSpy = vi.fn().mockResolvedValue(true);
        mockNotebookDocuments.value = [
            createMock<vscode.NotebookDocument>({ uri: editNbUri, isDirty: true, save: saveEditSpy }),
            createMock<vscode.NotebookDocument>({ uri: fileNbUri, isDirty: true, save: saveFileSpy }),
            createMock<vscode.NotebookDocument>({ uri: cleanNbUri, isDirty: false, save: saveCleanSpy }),
        ];

        const docs = new VsCodeHostDocuments();
        const saved: string[] = [];
        const sub = docs.onDidSaveDocument((uri) => {
            saved.push(uri.toString());
        });

        try {
            await docs.saveIfDirty(editNbUri);
            await docs.saveIfDirty(fileNbUri);
            await docs.saveIfDirty(cleanNbUri);
            expect(saveEditSpy).toHaveBeenCalledTimes(1);
            expect(saveFileSpy).toHaveBeenCalledTimes(1);
            expect(saveCleanSpy).not.toHaveBeenCalled();

            mockEmitters.saveNotebook?.(mockNotebookDocuments.value[0]);
            mockEmitters.saveText?.(createMock<vscode.TextDocument>({ uri: Uri.file('/repo/a.ts') }));
            expect(saved).toEqual([editNbUri.toString(), Uri.file('/repo/a.ts').toString()]);

            sub.dispose();
            mockEmitters.saveNotebook?.(mockNotebookDocuments.value[0]);
            mockEmitters.saveText?.(createMock<vscode.TextDocument>({ uri: Uri.file('/repo/b.ts') }));
            expect(saved).toHaveLength(2);
        } finally {
            sub.dispose();
            docs.dispose();
        }
    });
});

describe('VsCodeHostNavigation.openDiff', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('forwards preview, ViewColumn.Beside, and preserveFocus options to vscode.diff (#729)', async () => {
        const nav = new VsCodeHostNavigation();
        const leftUri = Uri.file('/tmp/left.ts');
        const rightUri = Uri.file('/tmp/right.ts');

        await nav.openDiff(leftUri, rightUri, 'Diff Beside', {
            preview: true,
            beside: true,
            preserveFocus: false,
        });

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('vscode.diff', leftUri, rightUri, 'Diff Beside', {
            preview: true,
            viewColumn: vscode.ViewColumn.Beside,
            preserveFocus: false,
        });
    });

    it('omits viewColumn when beside is false or omitted', async () => {
        const nav = new VsCodeHostNavigation();
        const leftUri = Uri.file('/tmp/left.ts');
        const rightUri = Uri.file('/tmp/right.ts');

        await nav.openDiff(leftUri, rightUri, 'Diff Here', { preview: true, beside: false, preserveFocus: false });

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('vscode.diff', leftUri, rightUri, 'Diff Here', {
            preview: true,
            viewColumn: undefined,
            preserveFocus: false,
        });
    });

    it('forwards preview, ViewColumn.Beside, and preserveFocus options to vscode.open (#729)', async () => {
        const nav = new VsCodeHostNavigation();
        const fileUri = Uri.file('/tmp/file.ts');

        await nav.openFile(fileUri, { preview: true, beside: true, preserveFocus: false });

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('vscode.open', fileUri, {
            preview: true,
            viewColumn: vscode.ViewColumn.Beside,
            preserveFocus: false,
        });
    });
});
