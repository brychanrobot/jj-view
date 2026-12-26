/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'svelte/server';
import * as vscode from 'vscode';
import { CommitDetailsController } from '../../core/controllers/commit-details-controller';
import { CommitDetailsToHostMessageSchema } from '../../core/host/ipc/commit-details-schemas';
import type { JjRepository } from '../../core/jj-repository';
import type { JjRepositoryManager } from '../../core/jj-repository-manager';
import { t } from '../../core/l10n';
import { createJjResourceState } from '../../core/scm-resource-state';
import { parseCommitDetailsUri, Uri } from '../../core/uri-utils';
import CommitDetailsApp from '../../core/webview/commit-details/CommitDetailsApp.svelte';
import { isTabInputCustom } from '../payloads/payload-helpers';
import { VsCodeHostEnvironment } from '../vscode-host-environment';
import { getWebviewHtml } from '../vscode-webview-html';

export class JjCommitDocument implements vscode.CustomDocument {
    public readonly uri: vscode.Uri;
    public readonly changeId: string;
    public readonly repoRoot?: Uri;

    constructor(uri: vscode.Uri, changeId: string, repoRoot?: Uri) {
        this.uri = uri;
        this.changeId = changeId;
        this.repoRoot = repoRoot;
    }

    dispose(): void {}
}

export type SsrRenderer = typeof render;

export class VsCodeCommitDetailsEditorProvider
    implements vscode.CustomEditorProvider<JjCommitDocument>, vscode.Disposable
{
    public static readonly viewType = 'jj-view.commitDetailsEditor';

    private readonly _onDidChangeCustomDocument = new vscode.EventEmitter<
        vscode.CustomDocumentEditEvent<JjCommitDocument>
    >();
    public readonly onDidChangeCustomDocument = this._onDidChangeCustomDocument.event;

    private readonly _onDidClosePanel = new vscode.EventEmitter<string>();
    public readonly onDidClosePanel = this._onDidClosePanel.event;

    private readonly _controllers = new Map<string, CommitDetailsController>();
    private readonly _controllerHosts = new Map<CommitDetailsController, VsCodeHostEnvironment>();
    private readonly _controllerPanelCounts = new Map<CommitDetailsController, number>();

    constructor(
        private readonly _extensionUri: Uri,
        private readonly _repositoryManager: JjRepositoryManager,
        private readonly _context: vscode.ExtensionContext,
        private readonly _renderer: SsrRenderer = render,
    ) {}

    private _disposeController(controller: CommitDetailsController): void {
        const host = this._controllerHosts.get(controller);
        this._controllerHosts.delete(controller);
        this._controllerPanelCounts.delete(controller);
        controller.dispose();
        host?.dispose();
    }

    private async _closeTabForPanel(
        document: JjCommitDocument,
        panel: vscode.WebviewPanel,
        controller: CommitDetailsController,
        isPanelDisposed: () => boolean,
    ): Promise<void> {
        const targetUri = document.uri.toString();
        const isMatchingTab = (tab: vscode.Tab): boolean =>
            isTabInputCustom(tab.input) &&
            tab.input.viewType === VsCodeCommitDetailsEditorProvider.viewType &&
            tab.input.uri.toString() === targetUri;

        const allGroups = vscode.window.tabGroups?.all ?? [];
        const panelGroup =
            panel.viewColumn !== undefined ? allGroups.find((g) => g.viewColumn === panel.viewColumn) : undefined;
        let matchingTab = panelGroup?.tabs.find((tab) => tab.isActive && isMatchingTab(tab));

        if (!matchingTab && panel.active) {
            const activeTab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
            if (activeTab && isMatchingTab(activeTab)) {
                matchingTab = activeTab;
            }
        }

        if (!matchingTab) {
            matchingTab = panelGroup?.tabs.find(isMatchingTab);
        }

        if (!matchingTab && (this._controllerPanelCounts.get(controller) ?? 0) <= 1) {
            for (const group of allGroups) {
                const candidate = group.tabs.find(isMatchingTab);
                if (candidate) {
                    matchingTab = candidate;
                    break;
                }
            }
        }

        if (matchingTab) {
            await vscode.window.tabGroups.close(matchingTab);
            return;
        }

        if (!isPanelDisposed() && !controller.hasUnsavedDraft) {
            panel.dispose();
        }
    }

    private _getControllerKey(changeId: string, repoRoot?: Uri): string {
        const rootPath = repoRoot?.fsPath ?? '';
        return rootPath ? `${rootPath}#${changeId}` : changeId;
    }

    public getController(changeId: string, repoRoot?: Uri): CommitDetailsController | undefined {
        const key = this._getControllerKey(changeId, repoRoot);
        return this._controllers.get(key) ?? this._controllers.get(changeId);
    }

    public async refresh(options?: { clearCache?: boolean; repo?: JjRepository }): Promise<void> {
        const shouldClearCache = options?.clearCache ?? true;
        const hasTargetRepo = options !== undefined && 'repo' in options;
        const targetRepo = options?.repo;
        if (hasTargetRepo && !targetRepo) {
            return;
        }
        const clearedRepos = new Set<JjRepository>();
        for (const controller of this._controllers.values()) {
            if (targetRepo && controller.repo !== targetRepo) {
                continue;
            }
            if (shouldClearCache && controller.repo && !clearedRepos.has(controller.repo)) {
                clearedRepos.add(controller.repo);
                await controller.repo.jj.clearCache();
            }
            await controller.load();
        }
    }

    public async saveCustomDocument(
        document: JjCommitDocument,
        _cancellation: vscode.CancellationToken,
    ): Promise<void> {
        const repo = document.repoRoot
            ? this._repositoryManager.getRepositoryForUri(document.repoRoot)
            : this._repositoryManager.focusedRepository;
        const key = this._getControllerKey(document.changeId, document.repoRoot ?? repo?.rootUri);
        const controller = this._controllers.get(key) ?? this._controllers.get(document.changeId);
        if (controller) {
            const success = await controller.save();
            if (!success) {
                throw new Error(t('Failed to save commit details for {0}', document.changeId));
            }
        }
    }

    public async saveCustomDocumentAs(
        document: JjCommitDocument,
        _destination: Uri,
        cancellation: vscode.CancellationToken,
    ): Promise<void> {
        await this.saveCustomDocument(document, cancellation);
    }

    public async revertCustomDocument(
        document: JjCommitDocument,
        _cancellation: vscode.CancellationToken,
    ): Promise<void> {
        const repo = document.repoRoot
            ? this._repositoryManager.getRepositoryForUri(document.repoRoot)
            : this._repositoryManager.focusedRepository;
        const key = this._getControllerKey(document.changeId, document.repoRoot ?? repo?.rootUri);
        const controller = this._controllers.get(key) ?? this._controllers.get(document.changeId);
        if (controller) {
            controller.revert();
        }
    }

    public backupCustomDocument(
        document: JjCommitDocument,
        _context: vscode.CustomDocumentBackupContext,
        _cancellation: vscode.CancellationToken,
    ): Promise<vscode.CustomDocumentBackup> {
        return Promise.resolve({
            id: document.uri.toString(),
            delete: () => {},
        });
    }

    public async openCustomDocument(
        uri: Uri,
        _openContext: vscode.CustomDocumentOpenContext,
        _token: vscode.CancellationToken,
    ): Promise<JjCommitDocument> {
        const { changeId, repoRoot } = parseCommitDetailsUri(uri);
        return new JjCommitDocument(uri, changeId, repoRoot);
    }

    public async resolveCustomEditor(
        document: JjCommitDocument,
        panel: vscode.WebviewPanel,
        _token: vscode.CancellationToken,
    ): Promise<void> {
        const repo = document.repoRoot
            ? this._repositoryManager.getRepositoryForUri(document.repoRoot)
            : this._repositoryManager.focusedRepository;
        if (!repo) {
            this._repositoryManager.outputChannel.info(
                `[VsCodeCommitDetailsEditorProvider.resolveCustomEditor] No Jujutsu repository resolved for document: ${document.uri.toString()} (repoRoot: ${document.repoRoot?.fsPath})`,
            );
            panel.dispose();
            return;
        }

        const controllerKey = this._getControllerKey(document.changeId, document.repoRoot ?? repo.rootUri);
        let controller = this._controllers.get(controllerKey);
        if (controller?.isDisposed) {
            this._controllers.delete(controllerKey);
            this._disposeController(controller);
            controller = undefined;
        }

        if (!controller) {
            const host = new VsCodeHostEnvironment({
                context: this._context,
                logger: this._repositoryManager.outputChannel,
            });
            const newController = new CommitDetailsController(document.changeId, repo, host, {
                logger: this._repositoryManager.outputChannel,
                onEditRecorded: (edit) => {
                    this._onDidChangeCustomDocument.fire({
                        document,
                        undo: edit.undo,
                        redo: edit.redo,
                        label: edit.label,
                    });
                },
                openDiff: async (payload) => {
                    try {
                        const wcChangeId = payload.isWorkingCopy ? payload.changeId : undefined;
                        const editableMutableDiffs =
                            repo.host.config.get<boolean>('editableMutableDiffs', true) ?? true;
                        const defaultBeside = repo.host.config.get<boolean>('openCommitDiffBeside', false) ?? false;
                        const beside = Boolean(payload.openBeside) || defaultBeside;
                        const openOptions = {
                            preview: true,
                            beside,
                            preserveFocus: false,
                        };
                        const state = createJjResourceState(payload.file, payload.changeId, repo.jj.workspaceRoot, {
                            editable: !payload.isImmutable && editableMutableDiffs,
                            openDiffOnClick: true,
                            workingCopyChangeId: wcChangeId,
                            mutableCommit: !payload.isImmutable,
                        });
                        if (state.command?.command === 'vscode.diff' && state.leftUri && state.rightUri) {
                            await host.nav.openDiff(
                                state.leftUri,
                                state.rightUri,
                                state.diffTitle ?? t('Diff'),
                                openOptions,
                            );
                            return;
                        }
                        if (state.command?.command === 'vscode.open') {
                            const target = state.command.arguments?.[0];
                            if (Uri.isUri(target)) {
                                await host.nav.openFile(target, openOptions);
                                return;
                            }
                        }
                        if (state.command) {
                            await vscode.commands.executeCommand(
                                state.command.command,
                                ...(state.command.arguments ?? []),
                            );
                        }
                    } catch (err: unknown) {
                        this._repositoryManager.outputChannel.error(
                            `[VsCodeCommitDetailsEditorProvider] Failed to open diff: ${String(err)}`,
                        );
                    }
                },
            });
            this._controllers.set(controllerKey, newController);
            this._controllerHosts.set(newController, host);
            controller = newController;

            let closeFired = false;
            newController.onDidClose(() => {
                if (closeFired) {
                    return;
                }
                closeFired = true;
                if (this._controllers.get(controllerKey) === newController) {
                    this._controllers.delete(controllerKey);
                }
                this._onDidClosePanel.fire(document.changeId);
                queueMicrotask(() => {
                    this._disposeController(newController);
                });
            });
        }

        const activeController = controller;
        this._controllerPanelCounts.set(activeController, (this._controllerPanelCounts.get(activeController) ?? 0) + 1);
        let isPanelDisposed = false;
        let isClosingPanel = false;

        const closeThisPanel = async (): Promise<void> => {
            if (isClosingPanel || isPanelDisposed) {
                return;
            }
            isClosingPanel = true;
            try {
                await this._closeTabForPanel(document, panel, activeController, () => isPanelDisposed);
            } finally {
                isClosingPanel = false;
            }
        };

        panel.webview.options = {
            enableScripts: true,
            localResourceRoots: [this._extensionUri],
            enableCommandUris: true,
        };

        const messageDisposable = panel.webview.onDidReceiveMessage(async (message: unknown) => {
            try {
                if (
                    typeof message === 'object' &&
                    message !== null &&
                    'type' in message &&
                    message.type === 'closePanel'
                ) {
                    const parsed = CommitDetailsToHostMessageSchema.safeParse(message);
                    if (parsed.success && parsed.data.type === 'closePanel') {
                        await closeThisPanel();
                        return;
                    }
                }
                await activeController.handleMessage(message);
            } catch (err) {
                this._repositoryManager.outputChannel.error(
                    `[VsCodeCommitDetailsEditorProvider] Error handling message for ${document.changeId}:`,
                    err instanceof Error ? err : new Error(String(err)),
                );
            }
        });
        const messengerDisposable = activeController.addMessenger(panel.webview);
        const closeDisposable = activeController.onDidClose(() => {
            if (!isPanelDisposed) {
                panel.dispose();
            }
        });

        // Dispose closeDisposable first so messengerDisposable firing onDidClose cannot re-enter panel.dispose().
        const panelDisposables: vscode.Disposable[] = [closeDisposable, messageDisposable, messengerDisposable];
        const panelDisposeSubscription = panel.onDidDispose(() => {
            isPanelDisposed = true;
            const remaining = (this._controllerPanelCounts.get(activeController) ?? 1) - 1;
            if (remaining > 0) {
                this._controllerPanelCounts.set(activeController, remaining);
            } else {
                this._controllerPanelCounts.delete(activeController);
            }
            for (const d of panelDisposables) {
                d.dispose();
            }
            panelDisposeSubscription.dispose();
        });

        const initialData = await activeController.getInitialPayload();
        if (isPanelDisposed) {
            return;
        }

        let initialHtml: string | undefined;
        if (initialData) {
            try {
                const rendered = this._renderer(CommitDetailsApp, {
                    props: { initialCommit: initialData },
                });
                initialHtml = rendered.body;
            } catch (err) {
                this._repositoryManager.outputChannel.warn(
                    `[VsCodeCommitDetailsEditorProvider] SSR failed for ${document.changeId}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
                );
            }
        }

        const html = getWebviewHtml({
            webview: panel.webview,
            extensionUri: this._extensionUri,
            scriptPath: ['dist', 'webview', 'commit-details.js'],
            title: t('Commit Details'),
            initialData,
            initialHtml,
        });

        panel.webview.html = html;
        if (isPanelDisposed) {
            return;
        }

        void activeController
            .load()
            .then((log) => {
                if (!log && !isPanelDisposed) {
                    panel.dispose();
                }
            })
            .catch((err) => {
                this._repositoryManager.outputChannel.error(
                    `[VsCodeCommitDetailsEditorProvider] Error loading commit ${document.changeId}:`,
                    err instanceof Error ? err : new Error(String(err)),
                );
                if (!isPanelDisposed) {
                    panel.dispose();
                }
            });
    }

    public dispose(): void {
        const pendingControllers = new Set<CommitDetailsController>([
            ...this._controllers.values(),
            ...this._controllerHosts.keys(),
        ]);
        for (const controller of pendingControllers) {
            this._disposeController(controller);
        }
        this._controllers.clear();
        this._controllerHosts.clear();
        this._controllerPanelCounts.clear();
        this._onDidChangeCustomDocument.dispose();
        this._onDidClosePanel.dispose();
    }
}
