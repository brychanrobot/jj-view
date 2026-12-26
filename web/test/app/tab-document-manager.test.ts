/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodeForgeRegistry } from '../../../src/core/code-forge-registry';
import type { HostFs, HostWatcher } from '../../../src/core/host/host-system';
import { NodeHostSystem } from '../../../src/core/host/node-host-system';
import type { RemoteHostSystem } from '../../../src/core/host/remote-host-system';
import type { JjEditFsService } from '../../../src/core/jj-edit-fs-service';
import { JjRepository } from '../../../src/core/jj-repository';
import type { ScmModel } from '../../../src/core/scm-model';
import type { JjResourceState } from '../../../src/core/scm-resource-state';
import { Uri } from '../../../src/core/uri-utils';
import { FakeHostEnvironment } from '../../../src/test/fake-host-environment';
import { TestRepo } from '../../../src/test/test-repo';
import { createMockLogOutputChannel } from '../../../src/test/test-utils';
import { type CommitDetailsSession, TabDocumentManager } from '../../src/app/tab-document-manager.svelte';
import type { InMemoryBridge } from '../../src/bridge/in-memory-bridge';
import { WebHostConfig, type WebHostDocuments, type WebHostEnvironment } from '../../src/host/web-host-environment';
import { NotificationService } from '../../src/notifications/notification-service';
import { createMock } from '../test-mock';

describe('TabDocumentManager', () => {
    it('opens, previews, pins, reorders, and closes tabs', () => {
        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: undefined,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const fileUri1 = Uri.file('/repo/file1.ts');
        const fileUri2 = Uri.file('/repo/file2.ts');
        const fileUri3 = Uri.file('/repo/file3.ts');

        // Open preview tab
        manager.openOrActivateTab(
            { type: 'file', uri: fileUri1, title: 'file1.ts', content: 'content 1' },
            { preview: true },
        );
        expect(manager.tabs.length).toBe(1);
        expect(manager.tabs[0].preview).toBe(true);
        expect(manager.activeTabId).toBe(manager.tabs[0].id);

        // Opening another preview tab replaces the existing preview tab
        manager.openOrActivateTab(
            { type: 'file', uri: fileUri2, title: 'file2.ts', content: 'content 2' },
            { preview: true },
        );
        expect(manager.tabs.length).toBe(1);
        expect(manager.tabs[0].title).toBe('file2.ts');
        expect(manager.tabs[0].preview).toBe(true);

        // Pin current tab
        manager.pinTab(manager.tabs[0].id);
        expect(manager.tabs[0].preview).toBe(false);

        // Now opening another preview tab does not replace the pinned tab
        manager.openOrActivateTab(
            { type: 'file', uri: fileUri3, title: 'file3.ts', content: 'content 3' },
            { preview: true },
        );
        expect(manager.tabs.length).toBe(2);
        expect(manager.tabs[1].title).toBe('file3.ts');
        expect(manager.tabs[1].preview).toBe(true);

        // Reorder tabs
        const tab2Id = manager.tabs[0].id;
        const tab3Id = manager.tabs[1].id;
        manager.handleReorderTabs(tab3Id, tab2Id, 'before');
        expect(manager.tabs[0].id).toBe(tab3Id);
        expect(manager.tabs[1].id).toBe(tab2Id);

        // Close tabs to the right
        manager.openOrActivateTab(
            { type: 'file', uri: fileUri1, title: 'file1.ts', content: 'content 1' },
            { preview: false },
        );
        expect(manager.tabs.length).toBe(3);
        manager.closeTabsToTheRight(manager.tabs[0].id);
        expect(manager.tabs.length).toBe(1);
        expect(manager.tabs[0].id).toBe(tab3Id);

        // Close other tabs
        manager.openOrActivateTab(
            { type: 'file', uri: fileUri2, title: 'file2.ts', content: 'content 2' },
            { preview: false },
        );
        expect(manager.tabs.length).toBe(2);
        const activeId = manager.tabs[1].id;
        manager.closeOtherTabs(activeId);
        expect(manager.tabs.length).toBe(1);
        expect(manager.tabs[0].id).toBe(activeId);

        // Close all tabs
        manager.closeAllTabs();
        expect(manager.tabs.length).toBe(0);
        expect(manager.activeTabId).toBeUndefined();
    });

    it('manages commitDetailsSessions lifecycle on closeTabById', () => {
        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: undefined,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        let sessionDisposed = false;
        const dummySession: CommitDetailsSession = {
            bridge: createMock<InMemoryBridge>(),
            controller: createMock(),
            disposed: false,
            dispose: () => {
                dummySession.disposed = true;
                sessionDisposed = true;
            },
        };

        const tabId = 'commit-details:rev123';
        manager.tabs.push({
            id: tabId,
            title: 'Commit rev123',
            preview: false,
            isDirty: false,
            view: { type: 'commit-details', changeId: 'rev123' },
        });
        manager.commitDetailsSessions.set(tabId, dummySession);

        expect(manager.commitDetailsSessions.has(tabId)).toBe(true);
        manager.closeTabById(tabId);
        expect(manager.commitDetailsSessions.has(tabId)).toBe(false);
        expect(sessionDisposed).toBe(true);
        expect(dummySession.disposed).toBe(true);
        expect(manager.tabs.length).toBe(0);
    });

    it('discards stale reload responses when tab refresh generation advances', async () => {
        let readCount = 0;
        let releaseFirstRead: (() => void) | undefined;
        const firstReadGate = new Promise<void>((resolve) => {
            releaseFirstRead = resolve;
        });
        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                readTextFile: async () => {
                    readCount++;
                    if (readCount === 1) {
                        await firstReadGate;
                        return 'stale content';
                    }
                    return 'fresh content';
                },
            }),
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const fileUri = Uri.file('/repo/file.ts');
        manager.openOrActivateTab({
            type: 'file',
            uri: fileUri,
            title: 'file.ts',
            content: 'initial content',
        });

        const firstReloadPromise = manager.reloadOpenDocumentTabs();
        const secondReloadPromise = manager.reloadOpenDocumentTabs();
        releaseFirstRead?.();
        await Promise.all([firstReloadPromise, secondReloadPromise]);

        const activeTab = manager.activeTab;
        expect(activeTab).toBeDefined();
        if (activeTab && activeTab.view.type === 'file') {
            expect(activeTab.view.content).toBe('fresh content');
        }
    });

    it('saves files via handleSaveFile and saveUriIfDirty', async () => {
        let savedUri: string | undefined;
        let savedContent: string | undefined;
        let didSaveNotifiedUri: Uri | undefined;
        let refreshReason: string | undefined;

        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                writeTextFile: async (filePath: string, text: string) => {
                    savedUri = filePath;
                    savedContent = text;
                },
                readTextFile: async () => 'sample text',
            }),
        });

        const mockWebHostEnv = createMock<WebHostEnvironment>({
            documents: createMock<WebHostDocuments>({
                notifyDidSaveDocument: (uri?: Uri) => {
                    didSaveNotifiedUri = uri;
                },
            }),
        });

        const mockScm = createMock<ScmModel>({
            refresh: async (options?: { reason?: string }) => {
                refreshReason = options?.reason;
            },
        });

        const manager = new TabDocumentManager({
            webHostEnv: mockWebHostEnv,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => mockScm,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const fileUri = Uri.file('/repo/test.ts');
        manager.openOrActivateTab({
            type: 'file',
            uri: fileUri,
            title: 'test.ts',
            content: 'original',
        });

        const activeTab = manager.activeTab;
        expect(activeTab).toBeDefined();
        if (!activeTab) {
            return;
        }

        activeTab.isDirty = true;
        await manager.handleSaveFile('saved by handleSaveFile');
        expect(savedContent).toBe('saved by handleSaveFile');
        expect(savedUri).toBeSameFsPath('/repo/test.ts');
        expect(activeTab.isDirty).toBe(false);
        expect(didSaveNotifiedUri?.fsPath).toBeSameFsPath('/repo/test.ts');
        expect(refreshReason).toBe('save-file');

        // Test saveUriIfDirty
        if (activeTab.view.type === 'file') {
            activeTab.view.content = 'modified content';
        }
        activeTab.isDirty = true;
        savedContent = undefined;
        savedUri = undefined;
        await manager.saveUriIfDirty(fileUri);
        expect(savedContent).toBe('modified content');
        expect(savedUri).toBeSameFsPath('/repo/test.ts');
        expect(activeTab.isDirty).toBe(false);
    });

    it('updates tab view content and clears isDirty before notifyDidSaveDocument on handleSaveFile', async () => {
        let notifiedForFileTab = false;
        let notifiedForDiffTab = false;
        let snapshotAtFileNotify: { isDirty: boolean | undefined; content: string | undefined } | undefined;
        let snapshotAtDiffNotify: { isDirty: boolean | undefined; modifiedContent: string | undefined } | undefined;

        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                writeTextFile: async () => {},
            }),
        });

        let manager: TabDocumentManager;
        const mockWebHostEnv = createMock<WebHostEnvironment>({
            documents: createMock<WebHostDocuments>({
                notifyDidSaveDocument: (uri: Uri) => {
                    if (uri.path.endsWith('/file.ts')) {
                        notifiedForFileTab = true;
                        const tab = manager.activeTab;
                        if (tab && tab.view.type === 'file') {
                            snapshotAtFileNotify = {
                                isDirty: tab.isDirty,
                                content: tab.view.content,
                            };
                        }
                    } else if (uri.path.endsWith('/diff.ts')) {
                        notifiedForDiffTab = true;
                        const tab = manager.activeTab;
                        if (tab && tab.view.type === 'diff') {
                            snapshotAtDiffNotify = {
                                isDirty: tab.isDirty,
                                modifiedContent: tab.view.modifiedContent,
                            };
                        }
                    }
                },
            }),
        });

        manager = new TabDocumentManager({
            webHostEnv: mockWebHostEnv,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const fileUri = Uri.file('/repo/file.ts');
        manager.openOrActivateTab({
            type: 'file',
            uri: fileUri,
            title: 'file.ts',
            content: 'initial text',
        });
        if (manager.activeTab) {
            manager.activeTab.isDirty = true;
        }
        await manager.handleSaveFile('saved text');
        expect(notifiedForFileTab).toBe(true);
        expect(snapshotAtFileNotify).toEqual({ isDirty: false, content: 'saved text' });

        const diffRightUri = Uri.file('/repo/diff.ts');
        const diffLeftUri = Uri.parse('jj-view:/repo/diff.ts');
        manager.openOrActivateTab({
            type: 'diff',
            leftUri: diffLeftUri,
            rightUri: diffRightUri,
            title: 'diff.ts',
            originalContent: 'before',
            modifiedContent: 'initial diff text',
            loaded: true,
        });
        if (manager.activeTab) {
            manager.activeTab.isDirty = true;
        }
        await manager.handleSaveFile('saved text');
        expect(notifiedForDiffTab).toBe(true);
        expect(snapshotAtDiffNotify).toEqual({ isDirty: false, modifiedContent: 'saved text' });
    });

    it('saves files via fsEditService for jj-edit scheme', async () => {
        let writtenBytes: Uint8Array | undefined;
        const mockEditFs = createMock<JjEditFsService>({
            writeFile: async (_uri: Uri, bytes: Uint8Array) => {
                writtenBytes = bytes;
            },
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: mockEditFs,
            fsViewService: undefined,
            remoteHostSystem: undefined,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const editUri = Uri.parse('jj-edit:/repo/edit.txt');
        manager.openOrActivateTab({
            type: 'file',
            uri: editUri,
            title: 'edit.txt',
            content: 'initial',
        });

        await manager.handleSaveFile('saved in edit service');
        expect(writtenBytes).toBeDefined();
        if (writtenBytes) {
            expect(new TextDecoder().decode(writtenBytes)).toBe('saved in edit service');
        }
    });

    it('discards file changes with handleDiscardFile', async () => {
        let restoredActionPayload: unknown;
        let scmRefreshReason: string | undefined;

        const mockScm = createMock<ScmModel>({
            refresh: async (options?: { reason?: string }) => {
                scmRefreshReason = options?.reason;
            },
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: undefined,
            resolveScmModelForUri: () => mockScm,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async (action: string, payload?: unknown) => {
                if (action === 'jj-view.restore') {
                    restoredActionPayload = payload;
                }
            },
        });

        const fileUri = Uri.file('/repo/discard.ts');
        const stateMock = createMock<JjResourceState>({
            resourceUri: fileUri,
            relativePath: 'discard.ts',
        });

        manager.openOrActivateTab({
            type: 'file',
            uri: fileUri,
            title: 'discard.ts',
            content: 'dirty content',
            resourceState: stateMock,
        });

        const targetTab = manager.activeTab;
        expect(targetTab).toBeDefined();
        if (!targetTab) {
            return;
        }
        targetTab.isDirty = true;
        await manager.handleDiscardFile();

        expect(restoredActionPayload).toBe(stateMock);
        expect(scmRefreshReason).toBe('discard-file');
        expect(manager.tabs.length).toBe(0);
    });

    it('propagates host write error during handleSaveFile and leaves tab dirty', async () => {
        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                writeTextFile: async () => {
                    throw new Error('disk write failed');
                },
            }),
        });

        let refreshed = false;
        const mockScm = createMock<ScmModel>({
            refresh: async () => {
                refreshed = true;
            },
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => mockScm,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const fileUri = Uri.file('/repo/err.ts');
        manager.openOrActivateTab({
            type: 'file',
            uri: fileUri,
            title: 'err.ts',
            content: 'clean',
        });

        const activeTab = manager.activeTab;
        expect(activeTab).toBeDefined();
        if (!activeTab) {
            return;
        }
        activeTab.isDirty = true;

        await expect(manager.handleSaveFile('new-data')).rejects.toThrow('disk write failed');
        expect(activeTab.isDirty).toBe(true);
        expect(refreshed).toBe(false);
    });

    it('saves merge tab and completes merge via persistTabContentAndNotify', async () => {
        let writtenPath: string | undefined;
        let writtenText: string | undefined;
        let notifiedUri: Uri | undefined;
        let scmReason: string | undefined;

        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                writeTextFile: async (filePath: string, text: string) => {
                    writtenPath = filePath;
                    writtenText = text;
                },
            }),
        });

        const mockWebHostEnv = createMock<WebHostEnvironment>({
            documents: createMock<WebHostDocuments>({
                notifyDidSaveDocument: (uri?: Uri) => {
                    notifiedUri = uri;
                },
            }),
        });

        const mockScm = createMock<ScmModel>({
            refresh: async (options?: { reason?: string }) => {
                scmReason = options?.reason;
            },
        });

        const manager = new TabDocumentManager({
            webHostEnv: mockWebHostEnv,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => mockScm,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const mergeUri = Uri.file('/repo/conflict.txt');
        manager.openOrActivateTab({
            type: 'merge',
            uri: mergeUri,
            title: 'conflict.txt (Merge)',
            baseContent: 'base',
            leftContent: 'left',
            rightContent: 'right',
            loaded: true,
        });

        const activeTab = manager.activeTab;
        expect(activeTab).toBeDefined();
        if (!activeTab) {
            return;
        }

        activeTab.isDirty = true;
        await manager.handleSaveFile('partially resolved');
        expect(writtenText).toBe('partially resolved');
        expect(writtenPath).toBeSameFsPath('/repo/conflict.txt');
        expect(activeTab.isDirty).toBe(false);
        expect(scmReason).toBe('save-file');
        expect(notifiedUri?.fsPath).toBeSameFsPath('/repo/conflict.txt');

        // Test handleCompleteMerge closes tab and refreshes SCM with complete-merge
        activeTab.isDirty = true;
        await manager.handleCompleteMerge('fully resolved');
        expect(writtenText).toBe('fully resolved');
        expect(scmReason).toBe('complete-merge');
        expect(manager.tabs.length).toBe(0);
    });

    it('closes deleted file tabs and keeps reloading sibling tabs when reloadOpenDocumentTabs hits ENOENT', async () => {
        const deletedUri = Uri.file('/repo/deleted.ts');
        const survivingUri = Uri.file('/repo/surviving.ts');

        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                readTextFile: async (filePath: string) => {
                    if (filePath.endsWith('deleted.ts')) {
                        throw new Error('ENOENT: no such file or directory');
                    }
                    return 'reloaded surviving content';
                },
            }),
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        manager.openOrActivateTab({
            type: 'file',
            uri: deletedUri,
            title: 'deleted.ts',
            content: 'stale deleted content',
        });
        manager.openOrActivateTab(
            {
                type: 'file',
                uri: survivingUri,
                title: 'surviving.ts',
                content: 'initial surviving content',
            },
            { preview: false },
        );

        expect(manager.tabs.length).toBe(2);
        await manager.reloadOpenDocumentTabs();

        expect(manager.tabs.length).toBe(1);
        expect(manager.tabs[0].title).toBe('surviving.ts');
        if (manager.tabs[0].view.type === 'file') {
            expect(manager.tabs[0].view.content).toBe('reloaded surviving content');
        }
    });

    it('closes clean diff tabs on ENOENT, preserves dirty tabs on ENOENT, and keeps tabs on non-ENOENT errors', async () => {
        const cleanDiffUri = Uri.file('/repo/deleted-diff.ts');
        const localizedEnoentUri = Uri.file('/repo/localized-deleted.ts');
        const dirtyDiffUri = Uri.file('/repo/dirty-deleted-diff.ts');
        const dirtyFileUri = Uri.file('/repo/dirty-deleted.ts');
        const permissionErrUri = Uri.file('/repo/eacces.ts');
        const survivingUri = Uri.file('/repo/ok.ts');

        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                readTextFile: async (filePath: string) => {
                    if (
                        filePath.endsWith('deleted-diff.ts') ||
                        filePath.endsWith('dirty-deleted-diff.ts') ||
                        filePath.endsWith('dirty-deleted.ts')
                    ) {
                        throw new Error('ENOENT: no such file or directory');
                    }
                    if (filePath.endsWith('localized-deleted.ts')) {
                        throw Object.assign(new Error('Das System kann die angegebene Datei nicht finden.'), {
                            code: 'ENOENT',
                        });
                    }
                    if (filePath.endsWith('eacces.ts')) {
                        throw new Error('EACCES: permission denied');
                    }
                    return 'updated ok content';
                },
            }),
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        manager.openOrActivateTab(
            {
                type: 'diff',
                leftUri: Uri.parse('jj-view:/repo/deleted-diff.ts'),
                rightUri: cleanDiffUri,
                title: 'deleted-diff.ts',
                originalContent: 'before',
                modifiedContent: 'after',
                loaded: true,
            },
            { preview: false },
        );
        manager.openOrActivateTab(
            {
                type: 'file',
                uri: localizedEnoentUri,
                title: 'localized-deleted.ts',
                content: 'stale localized content',
            },
            { preview: false },
        );
        manager.openOrActivateTab(
            {
                type: 'diff',
                leftUri: Uri.parse('jj-view:/repo/dirty-deleted-diff.ts'),
                rightUri: dirtyDiffUri,
                title: 'dirty-deleted-diff.ts',
                originalContent: 'before',
                modifiedContent: 'unsaved diff draft',
                loaded: true,
            },
            { preview: false },
        );
        manager.tabs[2].isDirty = true;

        manager.openOrActivateTab(
            {
                type: 'file',
                uri: dirtyFileUri,
                title: 'dirty-deleted.ts',
                content: 'unsaved draft',
            },
            { preview: false },
        );
        manager.tabs[3].isDirty = true;

        manager.openOrActivateTab(
            {
                type: 'file',
                uri: permissionErrUri,
                title: 'eacces.ts',
                content: 'existing content',
            },
            { preview: false },
        );
        manager.openOrActivateTab(
            {
                type: 'file',
                uri: survivingUri,
                title: 'ok.ts',
                content: 'initial ok content',
            },
            { preview: false },
        );

        await manager.reloadOpenDocumentTabs();

        expect(manager.tabs.map((t) => t.title)).toEqual([
            'dirty-deleted-diff.ts',
            'dirty-deleted.ts',
            'eacces.ts',
            'ok.ts',
        ]);
        if (manager.tabs[3].view.type === 'file') {
            expect(manager.tabs[3].view.content).toBe('updated ok content');
        }
    });

    it('isolates saves, dirty state, and content updates by explicit tabId across tab switches', async () => {
        const saved: Array<{ path: string; content: string }> = [];
        let releaseFirstSave: (() => void) | undefined;
        const firstSaveGate = new Promise<void>((resolve) => {
            releaseFirstSave = resolve;
        });

        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                writeTextFile: async (filePath: string, content: string) => {
                    saved.push({ path: filePath, content });
                    if (saved.length === 1) {
                        await firstSaveGate;
                    }
                },
            }),
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        manager.openOrActivateTab(
            { type: 'file', uri: Uri.file('/repo/a.ts'), title: 'a.ts', content: 'a0' },
            { preview: false },
        );
        const tabA = manager.tabs[0];
        manager.openOrActivateTab(
            { type: 'file', uri: Uri.file('/repo/b.ts'), title: 'b.ts', content: 'b0' },
            { preview: false },
        );
        const tabB = manager.tabs[1];
        expect(manager.activeTabId).toBe(tabB.id);

        // Updates bound to tabA must not touch currently active tabB.
        manager.setTabDirty(tabA.id, true);
        manager.updateTabContent(tabA.id, 'a1');
        expect(tabA.isDirty).toBe(true);
        expect(tabB.isDirty).toBe(false);
        if (tabA.view.type === 'file' && tabB.view.type === 'file') {
            expect(tabA.view.content).toBe('a1');
            expect(tabB.view.content).toBe('b0');
        }

        // Start saving tabA while tabB is active; edit tabA again mid-await so editVersion advances.
        const savePromise = manager.handleSaveFile('a1', tabA.id);
        manager.updateTabContent(tabA.id, 'a2');
        releaseFirstSave?.();
        await savePromise;

        expect(saved).toHaveLength(1);
        expect(saved[0].path).toBeSameFsPath('/repo/a.ts');
        expect(saved[0].content).toBe('a1');
        // Stale save completion must not overwrite 'a2' or clear tabA's dirty flag.
        expect(tabA.isDirty).toBe(true);
        if (tabA.view.type === 'file') {
            expect(tabA.view.content).toBe('a2');
        }
        expect(tabB.isDirty).toBe(false);

        // Saving the latest version clears isDirty cleanly.
        await manager.handleSaveFile('a2', tabA.id);
        expect(tabA.isDirty).toBe(false);
    });

    it('keeps merge tab open when edited while handleCompleteMerge is in flight', async () => {
        let releaseMergeSave: (() => void) | undefined;
        const mergeGate = new Promise<void>((resolve) => {
            releaseMergeSave = resolve;
        });

        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                writeTextFile: async () => {
                    await mergeGate;
                },
            }),
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        manager.openOrActivateTab({
            type: 'merge',
            uri: Uri.file('/repo/conflict.txt'),
            title: 'conflict.txt (Merge)',
            baseContent: 'base',
            leftContent: 'left',
            rightContent: 'right',
            loaded: true,
        });
        const mergeTab = manager.tabs[0];
        manager.setTabDirty(mergeTab.id, true);

        const completePromise = manager.handleCompleteMerge('resolved v1', mergeTab.id);
        manager.updateTabContent(mergeTab.id, 'resolved v2');
        releaseMergeSave?.();
        await completePromise;

        expect(manager.tabs).toHaveLength(1);
        expect(mergeTab.isDirty).toBe(true);
    });

    it('updates empty-string diff contents in openOrActivateTab without blanking on loaded=false placeholders (#575)', () => {
        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: undefined,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const leftUri = Uri.parse('jj-view:/repo/empty.ts');
        const rightUri = Uri.file('/repo/empty.ts');
        manager.openOrActivateTab({
            type: 'diff',
            leftUri,
            rightUri,
            title: 'empty.ts',
            originalContent: 'before',
            modifiedContent: 'after',
            loaded: true,
        });

        // Placeholder loaded=false must not blank an already-loaded diff tab
        manager.openOrActivateTab({
            type: 'diff',
            leftUri,
            rightUri,
            title: 'empty.ts',
            originalContent: '',
            modifiedContent: '',
            loaded: false,
        });
        const tab = manager.tabs[0];
        expect(tab.view.type).toBe('diff');
        if (tab.view.type === 'diff') {
            expect(tab.view.originalContent).toBe('before');
            expect(tab.view.modifiedContent).toBe('after');
        }

        // Loaded empty-string content must overwrite previous non-empty content
        manager.openOrActivateTab({
            type: 'diff',
            leftUri,
            rightUri,
            title: 'empty.ts',
            originalContent: '',
            modifiedContent: '',
            loaded: true,
        });
        expect(tab.view.type).toBe('diff');
        if (tab.view.type === 'diff') {
            expect(tab.view.originalContent).toBe('');
            expect(tab.view.modifiedContent).toBe('');
        }
    });

    it('re-reads clean file:// diff tabs on reactivation without clobbering edits or cancelling sibling reloads (#575)', async () => {
        let diskA = 'v1';
        let diskB = 'b1';
        let releaseA: (() => void) | undefined;
        let gateA: Promise<void> | undefined;
        let releaseB: (() => void) | undefined;
        let gateB: Promise<void> | undefined;

        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                readTextFile: async (filePath: string) => {
                    if (filePath.endsWith('a.ts')) {
                        if (gateA) {
                            await gateA;
                        }
                        return diskA;
                    }
                    if (gateB) {
                        await gateB;
                    }
                    return diskB;
                },
            }),
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const rightA = Uri.file('/repo/a.ts');
        const rightB = Uri.file('/repo/b.ts');
        await manager.loadDiffFromUris(undefined, rightA, 'a.ts');
        await manager.loadDiffFromUris(undefined, rightB, 'b.ts');
        const tabA = manager.tabs[0];
        const tabB = manager.tabs[1];
        expect(tabA.view.type === 'diff' && tabA.view.modifiedContent).toBe('v1');

        // Clean reactivation refreshes stale right side
        diskA = 'v2';
        await manager.loadDiffFromUris(undefined, rightA, 'a.ts');
        expect(tabA.view.type === 'diff' && tabA.view.modifiedContent).toBe('v2');

        // Mid-refresh edit preserves user content; concurrent reactivation of tabA does not cancel tabB reload
        diskA = 'v3-stale-disk';
        diskB = 'b2-reloaded';
        gateA = new Promise<void>((resolve) => {
            releaseA = resolve;
        });
        gateB = new Promise<void>((resolve) => {
            releaseB = resolve;
        });
        const reloadPromise = manager.reloadOpenDocumentTabs();
        const reactivatePromise = manager.loadDiffFromUris(undefined, rightA, 'a.ts');
        manager.updateTabContent(tabA.id, 'user-edit');
        releaseB?.();
        releaseA?.();
        await Promise.all([reloadPromise, reactivatePromise]);

        expect(tabA.view.type === 'diff' && tabA.view.modifiedContent).toBe('user-edit');
        expect(tabB.view.type === 'diff' && tabB.view.modifiedContent).toBe('b2-reloaded');
    });

    it('passes forceSnapshot: true when saving file:// tabs and false for jj-edit:// tabs (#575)', async () => {
        const refreshCalls: Array<{ forceSnapshot?: boolean; reason?: string }> = [];
        const mockScm = createMock<ScmModel>({
            refresh: async (options?: { forceSnapshot?: boolean; reason?: string }) => {
                refreshCalls.push(options ?? {});
            },
        });
        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                writeTextFile: async () => {},
            }),
        });
        const mockEditFs = createMock<JjEditFsService>({
            writeFile: async () => {},
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: mockEditFs,
            fsViewService: undefined,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => mockScm,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        manager.openOrActivateTab({
            type: 'file',
            uri: Uri.file('/repo/wc.ts'),
            title: 'wc.ts',
            content: 'old',
        });
        await manager.handleSaveFile('new', manager.tabs[0].id);

        manager.openOrActivateTab({
            type: 'file',
            uri: Uri.parse(`jj-edit:///repo/anc.ts?root=${encodeURIComponent('/repo')}&revision=anc123`),
            title: 'anc.ts',
            content: 'old',
        });
        await manager.handleSaveFile('new', manager.tabs[1].id);

        expect(refreshCalls).toEqual([
            { reason: 'save-file', forceSnapshot: true },
            { reason: 'save-file', forceSnapshot: false },
        ]);
    });

    it('closes tab on right-side ENOENT during reactivation but keeps tab open on left-side ENOENT (#575)', async () => {
        let leftShouldFail = false;
        let rightShouldFail = false;
        const mockHost = createMock<RemoteHostSystem>({
            fs: createMock<HostFs>({
                readTextFile: async () => {
                    if (rightShouldFail) {
                        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
                    }
                    return 'right-ok';
                },
            }),
        });
        const mockViewFs = createMock<NonNullable<TabDocumentManager['deps']['fsViewService']>>({
            readFile: async () => {
                if (leftShouldFail) {
                    throw Object.assign(new Error('ENOENT: left missing'), { code: 'ENOENT' });
                }
                return new TextEncoder().encode('left-ok');
            },
        });

        const manager = new TabDocumentManager({
            webHostEnv: undefined,
            notificationService: new NotificationService(),
            fsEditService: undefined,
            fsViewService: mockViewFs,
            remoteHostSystem: mockHost,
            resolveScmModelForUri: () => undefined,
            getCurrentSnapshot: () => undefined,
            getWorkspaceRoot: () => '/repo',
            openFileDiffForChange: async () => {},
            handleAction: async () => {},
        });

        const leftUri = Uri.parse('jj-view:/repo/f.ts');
        const rightUri = Uri.file('/repo/f.ts');
        await manager.loadDiffFromUris(leftUri, rightUri, 'f.ts');
        expect(manager.tabs).toHaveLength(1);

        // Left-side ENOENT keeps tab open
        leftShouldFail = true;
        await manager.loadDiffFromUris(leftUri, rightUri, 'f.ts');
        expect(manager.tabs).toHaveLength(1);

        // Right-side ENOENT closes clean file:// tab
        leftShouldFail = false;
        rightShouldFail = true;
        await manager.loadDiffFromUris(leftUri, rightUri, 'f.ts');
        expect(manager.tabs).toHaveLength(0);
    });

    it('closes only the target Commit Details tab when receiving closePanel via bridge (#674)', async () => {
        const testRepo = new TestRepo();
        let jjRepo: JjRepository | undefined;
        let manager: TabDocumentManager | undefined;
        try {
            testRepo.init();
            testRepo.writeFile('hello.txt', 'hello\n');
            testRepo.describe('commit details close test');
            const changeId = testRepo.getChangeId('@');

            const noopWatcher: HostWatcher = {
                watch: async () => ({ unsubscribe: async () => {} }),
            };
            const fakeHost = new FakeHostEnvironment(new NodeHostSystem({ watcher: noopWatcher }));
            const outputChannel = createMockLogOutputChannel({ appendLine: () => {} });
            jjRepo = new JjRepository(
                Uri.file(testRepo.path),
                path.join(testRepo.path, '.jj', 'repo'),
                new CodeForgeRegistry(),
                outputChannel,
                fakeHost,
            );
            await jjRepo.watcher.dispose();
            await jjRepo.activeRefresh;

            const webHostEnv = createMock<WebHostEnvironment>({
                config: new WebHostConfig(),
            });
            const mockScm = createMock<ScmModel>({ repo: jjRepo });

            manager = new TabDocumentManager({
                webHostEnv,
                notificationService: new NotificationService(),
                fsEditService: undefined,
                fsViewService: undefined,
                remoteHostSystem: undefined,
                resolveScmModelForUri: () => mockScm,
                getCurrentSnapshot: () => undefined,
                getWorkspaceRoot: () => testRepo.path,
                openFileDiffForChange: async () => {},
                handleAction: async () => {},
            });

            // Open a sibling file tab plus the Commit Details tab
            manager.openOrActivateTab(
                {
                    type: 'file',
                    uri: Uri.file(path.join(testRepo.path, 'hello.txt')),
                    title: 'hello.txt',
                    content: 'hi',
                },
                { preview: false },
            );
            const siblingTabId = manager.tabs[0].id;

            manager.openOrActivateTab(
                { type: 'commit-details', changeId, title: 'Commit Details' },
                { preview: false },
            );
            const detailsTab = manager.tabs.find((t) => t.view.type === 'commit-details');
            expect(detailsTab).toBeDefined();
            if (!detailsTab) {
                return;
            }
            manager.ensureCommitDetailsSession(detailsTab);
            const session = manager.commitDetailsSessions.get(detailsTab.id);
            expect(session).toBeDefined();
            if (!session) {
                return;
            }

            session.bridge.transport.postMessage({ type: 'closePanel' });
            await expect.poll(() => manager?.tabs.map((t) => t.id) ?? []).toEqual([siblingTabId]);
            expect(manager.commitDetailsSessions.has(detailsTab.id)).toBe(false);
            expect(session.disposed).toBe(true);
            expect(manager.activeTabId).toBe(siblingTabId);
        } finally {
            manager?.disposeCommitDetailsSessions();
            await jjRepo?.dispose();
            await testRepo.dispose();
        }
    });
});
