/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { CommitDetailsController } from '../../../src/core/controllers/commit-details-controller';
import type { HostOpenOptions } from '../../../src/core/host/host-environment';
import type { HostPlatform } from '../../../src/core/host/host-system';
import type { RemoteHostSystem } from '../../../src/core/host/remote-host-system';
import type { JjEditFsService } from '../../../src/core/jj-edit-fs-service';
import type { JjStatusEntry } from '../../../src/core/jj-types';
import type { JjViewFsService } from '../../../src/core/jj-view-fs-service';
import { t } from '../../../src/core/l10n';
import { pathBasename, stripLeadingSeparators } from '../../../src/core/path-utils';
import type { ScmModel, ScmSnapshot } from '../../../src/core/scm-model';
import { createJjResourceState, type JjResourceState } from '../../../src/core/scm-resource-state';
import { getRepoRelativePath, getRevisionFromUri, isWorkingCopyRevision, type Uri } from '../../../src/core/uri-utils';
import { OutputChannel } from '../../../src/utils/output-channel';
import { createInMemoryBridge, type InMemoryBridge } from '../bridge/in-memory-bridge';
import { getImageMimeType, uint8ArrayToDataUrl } from '../diff/binary-detection';
import type { WebHostEnvironment } from '../host/web-host-environment';
import { parseConflictMarkersFallback } from '../merge/three-way-merge';
import type { NotificationService } from '../notifications/notification-service';
import type { WebOutputChannel } from '../output/web-output-channel';
import { getTabId, type TabEntry, type TabReorderPosition, type TabViewData } from '../tabs/tab-types';

export interface TabDocumentManagerDeps {
    webHostEnv: WebHostEnvironment | undefined;
    notificationService: NotificationService;
    fsEditService: JjEditFsService | undefined;
    fsViewService: JjViewFsService | undefined;
    remoteHostSystem: RemoteHostSystem | undefined;
    resolveScmModelForUri: (uri?: Uri) => ScmModel | undefined;
    getCurrentSnapshot: () => ScmSnapshot | undefined;
    getWorkspaceRoot: () => string;
    getPlatform?: () => HostPlatform | string | undefined;
    openFileDiffForChange: (
        file: JjStatusEntry,
        changeId: string,
        isWorkingCopy: boolean,
        options: HostOpenOptions,
        isImmutable?: boolean,
    ) => Promise<void>;
    handleAction: (commandId: string, payload?: unknown) => Promise<void>;
    outputChannel?: WebOutputChannel;
}

export interface CommitDetailsSession {
    readonly bridge: InMemoryBridge;
    readonly controller: CommitDetailsController;
    disposed: boolean;
    dispose(): void;
}

export class TabDocumentManager {
    tabs = $state<TabEntry[]>([]);
    activeTabId = $state<string | undefined>();
    activeTabSelection = $state<{ startLine: number; endLine: number }[] | undefined>(undefined);
    commitDetailsSessions = new SvelteMap<string, CommitDetailsSession>();
    private readonly tabRefreshGenerations = new Map<string, number>();

    private async readDiffSides(
        leftUri?: Uri,
        rightUri?: Uri,
    ): Promise<
        { ok: true; leftText: string; rightText: string } | { ok: false; side: 'left' | 'right'; err: unknown }
    > {
        const [leftResult, rightResult] = await Promise.allSettled([
            this.resolveUriContent(leftUri),
            this.resolveUriContent(rightUri),
        ]);
        if (rightResult.status === 'rejected') {
            return { ok: false, side: 'right', err: rightResult.reason };
        }
        if (leftResult.status === 'rejected') {
            return { ok: false, side: 'left', err: leftResult.reason };
        }
        return { ok: true, leftText: leftResult.value, rightText: rightResult.value };
    }

    private bumpTabRefreshGeneration(tabId: string): number {
        const next = (this.tabRefreshGenerations.get(tabId) ?? 0) + 1;
        this.tabRefreshGenerations.set(tabId, next);
        return next;
    }

    private isCurrentTabRefreshGeneration(tabId: string, generation: number): boolean {
        return this.tabRefreshGenerations.get(tabId) === generation;
    }

    constructor(readonly deps: TabDocumentManagerDeps) {}

    get activeTab(): TabEntry | undefined {
        return this.tabs.find((t) => t.id === this.activeTabId);
    }

    get activeCommitDetailsSession(): CommitDetailsSession | undefined {
        return this.activeTab ? this.commitDetailsSessions.get(this.activeTab.id) : undefined;
    }

    ensureCommitDetailsSession(tab: TabEntry): void {
        if (tab.view.type !== 'commit-details') {
            return;
        }
        const model = this.deps.resolveScmModelForUri();
        const hostEnv = this.deps.webHostEnv;
        if (!model || !hostEnv) {
            return;
        }
        const tabId = tab.id;
        const changeId = tab.view.changeId;
        untrack(() => {
            if (this.commitDetailsSessions.has(tabId)) {
                return;
            }
            const logger = this.deps.outputChannel
                ? new OutputChannel(this.deps.outputChannel, 'CommitDetails')
                : undefined;
            const controller = new CommitDetailsController(changeId, model.repo, hostEnv, {
                logger,
                openDiff: async ({ file, changeId: cId, isImmutable, isWorkingCopy, openBeside }) => {
                    const defaultBeside = hostEnv.config.get<boolean>('openCommitDiffBeside', false) ?? false;
                    await this.deps.openFileDiffForChange(
                        file,
                        cId,
                        isWorkingCopy ?? false,
                        {
                            preview: true,
                            beside: Boolean(openBeside) || defaultBeside,
                            preserveFocus: false,
                        },
                        isImmutable,
                    );
                },
                onClosePanel: () => {
                    this.closeTabById(tabId);
                },
            });
            // An edited draft pins the tab, like a dirty file editor, so clicking
            // another commit opens a fresh preview instead of discarding the text.
            const syncDirty = (): void => {
                const liveTab = this.tabs.find((t) => t.id === tabId);
                if (!liveTab) {
                    return;
                }
                const dirty = controller.hasUnsavedDraft;
                if (liveTab.isDirty === dirty) {
                    return;
                }
                liveTab.isDirty = dirty;
                if (dirty) {
                    liveTab.preview = false;
                }
            };
            const bridge = createInMemoryBridge(async (msg) => {
                await controller.handleMessage(msg);
                syncDirty();
            });
            const subscriptions = [
                controller.addMessenger(bridge.messenger),
                controller.onDidUpdate(syncDirty),
                model.repo.onDidStatusChange(() => {
                    void controller.load();
                }),
            ];
            void controller.load();
            const session: CommitDetailsSession = {
                bridge,
                controller,
                disposed: false,
                dispose: () => {
                    session.disposed = true;
                    for (const subscription of subscriptions) {
                        subscription.dispose();
                    }
                    controller.dispose();
                },
            };
            this.commitDetailsSessions.set(tabId, session);
        });
    }

    openOrActivateTab(view: TabViewData, options?: HostOpenOptions): void {
        const tabId = getTabId(view);
        const existingIndex = this.tabs.findIndex((t) => t.id === tabId);

        if (existingIndex >= 0) {
            this.activeTabId = tabId;
            const existingTab = this.tabs[existingIndex];
            if (existingTab && view.type === 'diff' && existingTab.view.type === 'diff') {
                if (!existingTab.isDirty && view.loaded !== false) {
                    if (view.originalContent !== undefined || view.modifiedContent !== undefined) {
                        this.bumpTabRefreshGeneration(tabId);
                    }
                    if (view.originalContent !== undefined) {
                        existingTab.view.originalContent = view.originalContent;
                    }
                    if (view.modifiedContent !== undefined) {
                        existingTab.view.modifiedContent = view.modifiedContent;
                    }
                    if (view.loaded === true) {
                        existingTab.view.loaded = true;
                    }
                }
            }
            if (existingTab && view.type === 'multi-diff' && existingTab.view.type === 'multi-diff') {
                existingTab.view.files = view.files;
            }
            if (existingTab && view.type === 'merge' && existingTab.view.type === 'merge') {
                if (view.loaded) {
                    existingTab.view.baseContent = view.baseContent;
                    existingTab.view.leftContent = view.leftContent;
                    existingTab.view.rightContent = view.rightContent;
                    existingTab.view.loaded = true;
                }
            }
            if (options?.preview === false && existingTab.preview) {
                existingTab.preview = false;
            }
            return;
        }

        let title = t('Document');
        let tooltip: string | undefined;
        let iconClass: string | undefined;

        if (view.type === 'diff') {
            title = view.title;
            tooltip = view.rightUri?.fsPath || view.leftUri?.fsPath || view.title;
            iconClass = 'codicon codicon-diff';
        } else if (view.type === 'multi-diff') {
            title = view.title;
            tooltip = view.title;
            iconClass = 'codicon codicon-diff-multiple';
        } else if (view.type === 'commit-details') {
            title = view.title || t('Commit {0}', view.changeId.slice(0, 8));
            tooltip = t('Commit {0}', view.changeId);
            iconClass = 'codicon codicon-git-commit';
        } else if (view.type === 'file') {
            title = view.title;
            tooltip = view.uri.fsPath;
            iconClass = 'codicon codicon-file';
        } else if (view.type === 'merge') {
            title = view.title;
            tooltip = view.uri.fsPath || view.title;
            iconClass = 'codicon codicon-git-merge';
        } else if (view.type === 'comments') {
            title = t('Comments');
            tooltip = t('Review comments');
            iconClass = 'codicon codicon-comment-discussion';
        } else if (view.type === 'output') {
            title = t('Output');
            tooltip = t('JJ View diagnostic output channel');
            iconClass = 'codicon codicon-output';
        } else if (view.type === 'process-monitor') {
            title = t('Process Monitor');
            tooltip = t('JJ Process & Performance Monitor');
            iconClass = 'codicon codicon-pulse';
        }

        const isPreview = options?.preview ?? view.type === 'commit-details';
        const newTab: TabEntry = {
            id: tabId,
            title,
            tooltip,
            iconClass,
            preview: isPreview,
            isDirty: false,
            view,
        };

        if (isPreview) {
            const previewIndex = this.tabs.findIndex((t) => t.preview && !t.isDirty);
            if (previewIndex >= 0) {
                this.tabRefreshGenerations.delete(this.tabs[previewIndex].id);
                this.tabs[previewIndex] = newTab;
                this.activeTabId = newTab.id;
                this.ensureCommitDetailsSession(this.tabs[previewIndex]);
                return;
            }
        }

        this.tabs.push(newTab);
        this.activeTabId = newTab.id;
        this.ensureCommitDetailsSession(this.tabs[this.tabs.length - 1]);
    }

    closeTabById(tabId: string): void {
        this.tabRefreshGenerations.delete(tabId);
        const session = this.commitDetailsSessions.get(tabId);
        if (session) {
            session.dispose();
            this.commitDetailsSessions.delete(tabId);
        }
        const index = this.tabs.findIndex((t) => t.id === tabId);
        if (index === -1) {
            return;
        }

        this.tabs.splice(index, 1);

        if (this.activeTabId === tabId) {
            if (this.tabs.length === 0) {
                this.activeTabId = undefined;
            } else {
                const nextIndex = Math.min(index, this.tabs.length - 1);
                this.activeTabId = this.tabs[nextIndex].id;
            }
        }
    }

    closeTabByUri(uri: Uri): void {
        const uriStr = uri.toString();
        const toClose = this.tabs.filter((t) => {
            if (t.view.type === 'diff') {
                return t.view.rightUri?.toString() === uriStr || t.view.leftUri?.toString() === uriStr;
            }
            if (t.view.type === 'file' || t.view.type === 'merge') {
                return t.view.uri.toString() === uriStr;
            }
            return false;
        });
        for (const t of toClose) {
            this.closeTabById(t.id);
        }
    }

    closeOtherTabs(targetTabId: string): void {
        if (!this.tabs.some((t) => t.id === targetTabId)) {
            return;
        }
        for (const [id, session] of this.commitDetailsSessions) {
            if (id !== targetTabId) {
                session.dispose();
                this.commitDetailsSessions.delete(id);
            }
        }
        for (const id of Array.from(this.tabRefreshGenerations.keys())) {
            if (id !== targetTabId) {
                this.tabRefreshGenerations.delete(id);
            }
        }
        this.tabs = this.tabs.filter((t) => t.id === targetTabId);
        this.activeTabId = targetTabId;
    }

    closeTabsToTheRight(targetTabId: string): void {
        const idx = this.tabs.findIndex((t) => t.id === targetTabId);
        if (idx === -1) {
            return;
        }
        const toRemove = this.tabs.slice(idx + 1);
        for (const tab of toRemove) {
            this.tabRefreshGenerations.delete(tab.id);
            const session = this.commitDetailsSessions.get(tab.id);
            if (session) {
                session.dispose();
                this.commitDetailsSessions.delete(tab.id);
            }
        }
        this.tabs = this.tabs.slice(0, idx + 1);
        if (!this.tabs.some((t) => t.id === this.activeTabId)) {
            this.activeTabId = targetTabId;
        }
    }

    closeAllTabs(): void {
        for (const session of this.commitDetailsSessions.values()) {
            session.dispose();
        }
        this.commitDetailsSessions.clear();
        this.tabRefreshGenerations.clear();
        this.tabs = [];
        this.activeTabId = undefined;
    }

    pinTab(tabId: string): void {
        const tab = this.tabs.find((t) => t.id === tabId);
        if (tab) {
            tab.preview = false;
        }
    }

    handleReorderTabs(sourceTabId: string, targetTabId: string, position: TabReorderPosition): void {
        const sourceIndex = this.tabs.findIndex((t) => t.id === sourceTabId);
        const targetIndex = this.tabs.findIndex((t) => t.id === targetTabId);
        if (sourceIndex === -1 || targetIndex === -1 || sourceIndex === targetIndex) {
            return;
        }

        const [movedTab] = this.tabs.splice(sourceIndex, 1);
        const newTargetIndex = this.tabs.findIndex((t) => t.id === targetTabId);
        const insertIndex = position === 'before' ? newTargetIndex : newTargetIndex + 1;
        this.tabs.splice(insertIndex, 0, movedTab);
    }

    openCommentsTab(): void {
        this.openOrActivateTab({ type: 'comments' }, { preview: false });
    }

    openOutputTab(): void {
        this.openOrActivateTab({ type: 'output' }, { preview: false });
    }

    openProcessMonitorTab(): void {
        this.openOrActivateTab({ type: 'process-monitor' }, { preview: false });
    }

    async resolveUriContent(uri?: Uri): Promise<string> {
        if (!uri) {
            return '';
        }
        const start = performance.now();
        const uriPath = uri.path || uri.fsPath || '';
        const imageMimeType = getImageMimeType(uriPath);
        let content = '';
        if (imageMimeType) {
            let bytes: Uint8Array = new Uint8Array(0);
            try {
                if (uri.scheme === 'file' && this.deps.remoteHostSystem) {
                    bytes = await this.deps.remoteHostSystem.fs.readBinaryFile(uri.fsPath);
                } else if (uri.scheme === 'jj-view' && this.deps.fsViewService) {
                    bytes = await this.deps.fsViewService.readFile(uri);
                } else if (uri.scheme === 'jj-edit' && this.deps.fsEditService) {
                    bytes = await this.deps.fsEditService.readFile(uri);
                }
            } catch {
                bytes = new Uint8Array(0);
            }
            content = uint8ArrayToDataUrl(bytes, imageMimeType);
        } else if (uri.scheme === 'file' && this.deps.remoteHostSystem) {
            content = await this.deps.remoteHostSystem.fs.readTextFile(uri.fsPath);
        } else if (uri.scheme === 'jj-view' && this.deps.fsViewService) {
            const bytes = await this.deps.fsViewService.readFile(uri);
            content = new TextDecoder().decode(bytes);
        } else if (uri.scheme === 'jj-edit' && this.deps.fsEditService) {
            const bytes = await this.deps.fsEditService.readFile(uri);
            content = new TextDecoder().decode(bytes);
        }
        const duration = performance.now() - start;
        if (typeof console !== 'undefined' && console.log) {
            console.log(
                `[Perf:App] resolveUriContent(${uri.scheme}://${uri.path || uri.fsPath}) took ${duration.toFixed(1)}ms (${content.length} chars)`,
            );
        }
        return content;
    }

    async loadDiffFromUris(
        leftUri?: Uri,
        rightUri?: Uri,
        title?: string,
        resourceState?: JjResourceState,
        options?: HostOpenOptions,
    ): Promise<void> {
        const start = performance.now();
        const diffTitle = title || rightUri?.fsPath || leftUri?.fsPath || t('Diff');
        if (typeof console !== 'undefined' && console.log) {
            console.log(`[Perf:App] loadDiffFromUris(${diffTitle}) starting`);
        }
        const tabId = getTabId({
            type: 'diff',
            leftUri,
            rightUri,
            title: diffTitle,
        });
        const existingTab = this.tabs.find((t) => t.id === tabId);
        if (
            existingTab &&
            existingTab.view.type === 'diff' &&
            (existingTab.view.loaded ||
                existingTab.isDirty ||
                existingTab.view.originalContent ||
                existingTab.view.modifiedContent)
        ) {
            this.activeTabId = tabId;
            if (options?.preview === false && existingTab.preview) {
                existingTab.preview = false;
            }
            if (resourceState) {
                existingTab.view.resourceState = resourceState;
            }
            if (existingTab.isDirty || rightUri?.scheme !== 'file') {
                return;
            }
            const refreshGen = this.bumpTabRefreshGeneration(tabId);
            const startEditVersion = existingTab.editVersion ?? 0;
            const readResult = await this.readDiffSides(leftUri, rightUri);
            if (!this.isCurrentTabRefreshGeneration(tabId, refreshGen)) {
                return;
            }
            const targetTab = this.tabs.find((t) => t.id === tabId);
            if (!targetTab || targetTab.view.type !== 'diff') {
                return;
            }
            if (!readResult.ok) {
                if (readResult.side === 'right' && !targetTab.isDirty && this.isFileNotFoundError(readResult.err)) {
                    this.closeTabById(tabId);
                } else {
                    console.error('Failed to refresh diff tab on reactivation:', readResult.err);
                }
                return;
            }
            if (targetTab.view.originalContent !== readResult.leftText) {
                targetTab.view.originalContent = readResult.leftText;
            }
            if (
                !targetTab.isDirty &&
                (targetTab.editVersion ?? 0) === startEditVersion &&
                targetTab.view.modifiedContent !== readResult.rightText
            ) {
                targetTab.view.modifiedContent = readResult.rightText;
            }
            targetTab.view.loaded = true;
            return;
        }

        this.openOrActivateTab(
            {
                type: 'diff',
                leftUri,
                rightUri,
                title: diffTitle,
                resourceState,
                originalContent: '',
                modifiedContent: '',
                loaded: false,
            },
            options,
        );

        const initialTab = this.tabs.find((t) => t.id === tabId);
        const startEditVersion = initialTab?.editVersion ?? 0;
        const loadGen = this.bumpTabRefreshGeneration(tabId);

        try {
            const [leftText, rightText] = await Promise.all([
                this.resolveUriContent(leftUri),
                this.resolveUriContent(rightUri),
            ]);
            if (!this.isCurrentTabRefreshGeneration(tabId, loadGen)) {
                return;
            }
            const targetTab = this.tabs.find((t) => t.id === tabId);
            if (targetTab && targetTab.view.type === 'diff') {
                targetTab.view.originalContent = leftText;
                if (!targetTab.isDirty && (targetTab.editVersion ?? 0) === startEditVersion) {
                    targetTab.view.modifiedContent = rightText;
                }
                targetTab.view.loaded = true;
            }
            const totalDuration = performance.now() - start;
            if (typeof console !== 'undefined' && console.log) {
                console.log(
                    `[Perf:App] loadDiffFromUris(${diffTitle}) resolved in ${totalDuration.toFixed(1)}ms (left: ${leftText.length} chars, right: ${rightText.length} chars)`,
                );
            }
        } catch (err) {
            console.error('Failed to load file contents for diff:', err);
        }
    }

    async loadDiffContents(state: JjResourceState, options?: HostOpenOptions): Promise<void> {
        await this.loadDiffFromUris(
            state.leftUri,
            state.rightUri,
            state.diffTitle || state.resourceUri.fsPath,
            state,
            options,
        );
    }

    private isFileNotFoundError(err: unknown): boolean {
        if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
            return true;
        }
        const message = err instanceof Error ? err.message : String(err);
        const lower = message.toLowerCase();
        return (
            lower.includes('enoent') ||
            lower.includes('no such file') ||
            lower.includes('cannot find the file') ||
            lower.includes('does not exist') ||
            lower.includes('not found')
        );
    }

    async reloadOpenDocumentTabs(): Promise<void> {
        const reloads: Promise<void>[] = [];
        for (const tab of this.tabs) {
            const tabId = tab.id;
            if (tab.view.type === 'diff' && tab.view.loaded) {
                const { leftUri, rightUri } = tab.view;
                const refreshGen = this.bumpTabRefreshGeneration(tabId);
                const startEditVersion = tab.editVersion ?? 0;
                reloads.push(
                    (async () => {
                        const readResult = await this.readDiffSides(leftUri, rightUri);
                        if (!this.isCurrentTabRefreshGeneration(tabId, refreshGen)) {
                            return;
                        }
                        const target = this.tabs.find((t) => t.id === tabId);
                        if (!target || target.view.type !== 'diff') {
                            return;
                        }
                        if (!readResult.ok) {
                            if (
                                readResult.side === 'right' &&
                                !target.isDirty &&
                                rightUri?.scheme === 'file' &&
                                this.isFileNotFoundError(readResult.err)
                            ) {
                                this.closeTabById(tabId);
                            } else {
                                console.error(`Failed to reload diff tab ${tabId}:`, readResult.err);
                            }
                            return;
                        }
                        if (target.view.originalContent !== readResult.leftText) {
                            target.view.originalContent = readResult.leftText;
                        }
                        if (
                            !target.isDirty &&
                            (target.editVersion ?? 0) === startEditVersion &&
                            target.view.modifiedContent !== readResult.rightText
                        ) {
                            target.view.modifiedContent = readResult.rightText;
                        }
                    })(),
                );
                continue;
            }
            if (tab.view.type === 'file' && !tab.isDirty) {
                const { uri } = tab.view;
                const refreshGen = this.bumpTabRefreshGeneration(tabId);
                const startEditVersion = tab.editVersion ?? 0;
                reloads.push(
                    (async () => {
                        try {
                            const content = await this.resolveUriContent(uri);
                            if (!this.isCurrentTabRefreshGeneration(tabId, refreshGen)) {
                                return;
                            }
                            const target = this.tabs.find((t) => t.id === tabId);
                            if (
                                !target ||
                                target.view.type !== 'file' ||
                                target.isDirty ||
                                (target.editVersion ?? 0) !== startEditVersion ||
                                target.view.content === content
                            ) {
                                return;
                            }
                            target.view.content = content;
                        } catch (err) {
                            if (!this.isCurrentTabRefreshGeneration(tabId, refreshGen)) {
                                return;
                            }
                            const target = this.tabs.find((t) => t.id === tabId);
                            if (target && !target.isDirty && uri.scheme === 'file' && this.isFileNotFoundError(err)) {
                                this.closeTabById(tabId);
                            } else {
                                console.error(`Failed to reload file tab ${tabId}:`, err);
                            }
                        }
                    })(),
                );
                continue;
            }
            if (tab.view.type === 'multi-diff') {
                const files = tab.view.files;
                const refreshGen = this.bumpTabRefreshGeneration(tabId);
                reloads.push(
                    (async () => {
                        try {
                            const contents = await Promise.all(
                                files.map(async (file) => {
                                    const [originalContent, modifiedContent] = await Promise.all([
                                        this.resolveUriContent(file.leftUri),
                                        this.resolveUriContent(file.rightUri),
                                    ]);
                                    return { originalContent, modifiedContent };
                                }),
                            );
                            if (!this.isCurrentTabRefreshGeneration(tabId, refreshGen)) {
                                return;
                            }
                            const target = this.tabs.find((t) => t.id === tabId);
                            if (!target || target.view.type !== 'multi-diff' || target.view.files !== files) {
                                return;
                            }
                            const changed = files.some(
                                (file, i) =>
                                    file.originalContent !== contents[i].originalContent ||
                                    file.modifiedContent !== contents[i].modifiedContent,
                            );
                            if (!changed) {
                                return;
                            }
                            // The multi-diff viewer re-renders on array identity, not on
                            // nested fields, so swap in a new array rather than mutating.
                            target.view.files = files.map((file, i) => ({ ...file, ...contents[i] }));
                        } catch (err) {
                            console.error(`Failed to reload multi-diff tab ${tabId}:`, err);
                        }
                    })(),
                );
            }
        }
        await Promise.allSettled(reloads);
    }

    async loadFileFromUri(uri: Uri, options?: HostOpenOptions): Promise<void> {
        const platform = this.deps.getPlatform?.();
        const wsRoot = this.deps.resolveScmModelForUri(uri)?.repo.rootUri.fsPath ?? this.deps.getWorkspaceRoot();
        const relPath = getRepoRelativePath(uri, wsRoot, platform);
        const cleanPath = stripLeadingSeparators(relPath, platform);
        const fileName = pathBasename(cleanPath, platform) || cleanPath || 'file';

        let matchingState: JjResourceState | undefined;
        const uriRevision = uri.scheme === 'file' ? '@' : (getRevisionFromUri(uri) ?? '@');
        const snap = this.deps.getCurrentSnapshot();
        const isWc = isWorkingCopyRevision(uriRevision, snap?.currentEntry?.change_id);
        if (isWc) {
            const change = snap?.workingCopyChanges?.find((c: JjStatusEntry) => c.path === cleanPath);
            if (change) {
                matchingState = createJjResourceState(change, '@', wsRoot, {
                    squashable: snap?.parentMutable ?? false,
                    canSquashIntoAncestor: snap?.canSquashIntoAncestor,
                    multipleAncestors: (snap?.ancestors.length ?? 0) > 1,
                    openDiffOnClick: true,
                    hasChild: snap?.hasChild ?? false,
                    workingCopyChangeId: snap?.currentEntry?.change_id,
                    platform,
                });
            }
        } else if (uri.scheme === 'jj-edit') {
            matchingState = createJjResourceState({ path: cleanPath, status: 'modified' }, uriRevision, wsRoot, {
                editable: true,
                openDiffOnClick: true,
                workingCopyChangeId: snap?.currentEntry?.change_id,
                platform,
            });
        }

        this.openOrActivateTab(
            {
                type: 'file',
                uri,
                title: fileName,
                content: '',
                resourceState: matchingState,
            },
            options,
        );

        const tabId = getTabId({ type: 'file', uri, title: fileName });
        const initialTab = this.tabs.find((t) => t.id === tabId);
        const startEditVersion = initialTab?.editVersion ?? 0;
        const loadGen = this.bumpTabRefreshGeneration(tabId);

        try {
            const content = await this.resolveUriContent(uri);
            if (!this.isCurrentTabRefreshGeneration(tabId, loadGen)) {
                return;
            }
            const targetTab = this.tabs.find((t) => t.id === tabId);
            if (targetTab && targetTab.view.type === 'file') {
                if (!targetTab.isDirty && (targetTab.editVersion ?? 0) === startEditVersion) {
                    targetTab.view.content = content;
                }
            }
        } catch (err) {
            console.error('Failed to load file contents for file viewer:', err);
        }
    }

    setTabDirty(tabId: string, dirty: boolean): void {
        const tab = this.tabs.find((t) => t.id === tabId);
        if (!tab) {
            return;
        }
        tab.isDirty = dirty;
        if (dirty) {
            tab.preview = false;
        }
    }

    updateTabContent(tabId: string, content: string): void {
        const tab = this.tabs.find((t) => t.id === tabId);
        if (!tab) {
            return;
        }
        tab.editVersion = (tab.editVersion ?? 0) + 1;
        if (tab.view.type === 'diff') {
            tab.view.modifiedContent = content;
        } else if (tab.view.type === 'file') {
            tab.view.content = content;
        } else if (tab.view.type === 'merge') {
            tab.view.resolvedContent = content;
        }
    }

    private async persistTabContentAndNotify(
        tab: TabEntry,
        targetUri: Uri,
        content: string,
        refreshReason: string,
        syncViewContent = false,
    ): Promise<void> {
        const savedEditVersion = tab.editVersion ?? 0;
        if (targetUri.scheme === 'jj-edit' && this.deps.fsEditService) {
            await this.deps.fsEditService.writeFile(targetUri, new TextEncoder().encode(content));
        } else if (this.deps.remoteHostSystem) {
            await this.deps.remoteHostSystem.fs.writeTextFile(targetUri.fsPath, content);
        }
        if ((tab.editVersion ?? 0) === savedEditVersion) {
            if (syncViewContent) {
                if (tab.view.type === 'diff') {
                    tab.view.modifiedContent = content;
                } else if (tab.view.type === 'file') {
                    tab.view.content = content;
                } else if (tab.view.type === 'merge') {
                    tab.view.resolvedContent = content;
                }
            }
            tab.isDirty = false;
        }
        this.deps.webHostEnv?.documents.notifyDidSaveDocument(targetUri);
        const targetScm = this.deps.resolveScmModelForUri(targetUri);
        if (targetScm) {
            await targetScm.refresh({
                reason: refreshReason,
                forceSnapshot: targetUri.scheme === 'file',
            });
        }
    }

    async handleSaveFile(newContent: string, tabId?: string): Promise<void> {
        const tab = tabId ? this.tabs.find((t) => t.id === tabId) : this.activeTab;
        if (!tab) {
            return;
        }
        let targetUri: Uri | undefined;
        if (tab.view.type === 'diff') {
            targetUri = tab.view.rightUri;
        } else if (tab.view.type === 'file' || tab.view.type === 'merge') {
            targetUri = tab.view.uri;
        }
        if (!targetUri) {
            return;
        }
        await this.persistTabContentAndNotify(tab, targetUri, newContent, 'save-file', true);
    }

    async saveUriIfDirty(uri: Uri): Promise<void> {
        const uriStr = uri.toString();
        const targetTab = this.tabs.find(
            (t) =>
                t.isDirty &&
                ((t.view.type === 'diff' && t.view.rightUri?.toString() === uriStr) ||
                    ((t.view.type === 'file' || t.view.type === 'merge') && t.view.uri.toString() === uriStr)),
        );
        if (targetTab) {
            let content = '';
            let targetUri: Uri | undefined;
            if (targetTab.view.type === 'diff' && targetTab.view.rightUri) {
                content = targetTab.view.modifiedContent ?? '';
                targetUri = targetTab.view.rightUri;
            } else if (targetTab.view.type === 'file') {
                content = targetTab.view.content ?? '';
                targetUri = targetTab.view.uri;
            } else if (targetTab.view.type === 'merge') {
                content = targetTab.view.resolvedContent ?? '';
                targetUri = targetTab.view.uri;
            }
            if (targetUri) {
                await this.persistTabContentAndNotify(targetTab, targetUri, content, 'save-file', true);
            }
        }
    }

    async handleDiscardFile(tabId?: string): Promise<void> {
        const tab = tabId ? this.tabs.find((t) => t.id === tabId) : this.activeTab;
        if (!tab) {
            return;
        }
        if (tab.view.type === 'diff' && tab.view.resourceState) {
            const state = tab.view.resourceState;
            await this.deps.handleAction('jj-view.restore', state);
            const targetScm = this.deps.resolveScmModelForUri(state.resourceUri);
            if (targetScm) {
                await targetScm.refresh({ reason: 'discard-file' });
            }
            this.closeTabById(tab.id);
            return;
        }
        if (tab.view.type === 'file') {
            if (tab.view.resourceState) {
                await this.deps.handleAction('jj-view.restore', tab.view.resourceState);
                const targetScm = this.deps.resolveScmModelForUri(tab.view.resourceState.resourceUri);
                if (targetScm) {
                    await targetScm.refresh({ reason: 'discard-file' });
                }
            } else if (tab.view.uri.scheme === 'file' || tab.view.uri.scheme === 'jj-edit') {
                const content = await this.resolveUriContent(tab.view.uri);
                tab.view.content = content;
            }
            tab.isDirty = false;
            this.closeTabById(tab.id);
        }
    }

    async handleResolveConflict(tabId?: string): Promise<void> {
        const tab = tabId ? this.tabs.find((t) => t.id === tabId) : this.activeTab;
        if (!tab || tab.view.type !== 'diff' || !tab.view.resourceState) {
            return;
        }
        const targetScm = this.deps.resolveScmModelForUri(tab.view.resourceState.resourceUri);
        if (targetScm) {
            await targetScm.refresh({ reason: 'resolve-conflict' });
        }
        await this.loadDiffContents(tab.view.resourceState, { preview: false });
    }

    async loadConflictPartsForResource(
        conflictPath: string,
        uri: Uri,
    ): Promise<{ base: string; left: string; right: string }> {
        const targetScm = this.deps.resolveScmModelForUri(uri);
        if (targetScm) {
            try {
                return await targetScm.jj.getConflictParts(conflictPath);
            } catch {
                // Fall through to conflict marker fallback parser if jj resolve capture fails
            }
        }
        const rawContent = await this.resolveUriContent(uri);
        const parsed = parseConflictMarkersFallback(rawContent);
        if (parsed) {
            return parsed;
        }
        return { base: rawContent, left: rawContent, right: rawContent };
    }

    async openMergeEditorForResource(state: JjResourceState, options?: HostOpenOptions): Promise<void> {
        const uri = state.resourceUri;
        const platform = this.deps.getPlatform?.();
        const targetScm = this.deps.resolveScmModelForUri(uri);
        const wsRoot = targetScm?.repo.rootUri.fsPath ?? this.deps.getWorkspaceRoot();
        const rawRel = state.relativePath || getRepoRelativePath(uri, wsRoot, platform);
        const cleanPath = stripLeadingSeparators(rawRel, platform);
        const targetSnap = targetScm?.snapshot ?? this.deps.getCurrentSnapshot();
        const conflictPath = targetSnap?.conflictedPaths.find((p: string) => p === cleanPath) || cleanPath;
        const fileName = pathBasename(conflictPath, platform) || conflictPath || t('Merge');
        const mergeTitle = t('{0} (Merge)', fileName);

        this.openOrActivateTab(
            {
                type: 'merge',
                uri,
                title: mergeTitle,
                baseContent: '',
                leftContent: '',
                rightContent: '',
                resourceState: state,
                loaded: false,
            },
            options ?? { preview: false },
        );

        try {
            const parts = await this.loadConflictPartsForResource(conflictPath, uri);
            const tabId = getTabId({
                type: 'merge',
                uri,
                title: mergeTitle,
                baseContent: '',
                leftContent: '',
                rightContent: '',
            });
            const targetTab = this.tabs.find((t) => t.id === tabId);
            if (!targetTab || targetTab.view.type !== 'merge') {
                return;
            }
            targetTab.view.baseContent = parts.base;
            targetTab.view.leftContent = parts.left;
            targetTab.view.rightContent = parts.right;
            targetTab.view.loaded = true;
        } catch (err) {
            console.error('Failed to load conflict parts for merge editor:', err);
        }
    }

    async handleCompleteMerge(resolvedContent: string, tabId?: string): Promise<void> {
        const tab = tabId ? this.tabs.find((t) => t.id === tabId) : this.activeTab;
        if (!tab || tab.view.type !== 'merge') {
            return;
        }
        const targetUri = tab.view.uri;
        const closingTabId = tab.id;
        const startEditVersion = tab.editVersion ?? 0;
        await this.persistTabContentAndNotify(tab, targetUri, resolvedContent, 'complete-merge');
        if ((tab.editVersion ?? 0) === startEditVersion) {
            this.closeTabById(closingTabId);
        }
    }

    syncCommitDetailsSessions(): void {
        const liveIds = new Set<string>();
        for (const tab of this.tabs) {
            if (tab.view.type === 'commit-details') {
                liveIds.add(tab.id);
                this.ensureCommitDetailsSession(tab);
            }
        }
        untrack(() => {
            for (const [tabId, session] of this.commitDetailsSessions) {
                if (liveIds.has(tabId)) {
                    continue;
                }
                session.dispose();
                this.commitDetailsSessions.delete(tabId);
            }
        });
    }

    disposeCommitDetailsSessions(): void {
        for (const session of this.commitDetailsSessions.values()) {
            session.dispose();
        }
        this.commitDetailsSessions.clear();
    }
}
