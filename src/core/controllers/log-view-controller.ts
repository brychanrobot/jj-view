/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { CoalescingQueue } from '../../utils/coalescing-queue';
import { getErrorMessage, toError } from '../../utils/error-utils';
import { canAbsorbCommit, isRootCommit } from '../../utils/jj-utils';
import type { LoggerChannel } from '../../utils/output-channel';
import { type CodeForgeService, MANUAL_REFRESH_REASON } from '../code-forge-service';
import { type Disposable, type Event, EventEmitter } from '../host/events';
import type { HostEnvironment } from '../host/host-environment';
import {
    type LogViewHostToWebviewMessage,
    type LogViewPayload,
    type LogViewToHostMessage,
    LogViewToHostMessageSchema,
    TOGGLEABLE_COMMIT_ACTIONS,
    type ToggleableCommitAction,
} from '../host/ipc/log-view-schemas';
import { showJjError } from '../host/ui-helpers';
import {
    createWebviewRpcReceiver,
    type WebviewPostMessageLike,
    type WebviewRpcReceiver,
} from '../host/webview-rpc-dispatcher';
import { JjContextKey } from '../jj-context-keys';
import type { JjRepository } from '../jj-repository';
import type { JjService, RebaseOptions } from '../jj-service';
import type { JjLogEntry } from '../jj-types';
import { t } from '../l10n';
import { Uri } from '../uri-utils';

export interface LogViewControllerOptions {
    messenger?: WebviewPostMessageLike;
    logger?: LoggerChannel;
    onSelectionChange?: (commitIds: string[]) => void;
}

export class LogViewController implements Disposable {
    private static readonly HIDDEN_ACTIONS_STORAGE_KEY = 'jj-view.hiddenCommitActions';
    private _disposed = false;
    private readonly _disposables: Disposable[] = [];
    private _codeForgeDisposable: Disposable | undefined;
    private _codeForgeRefreshPromise: Promise<void> | undefined;
    /** Set by a manual refresh so the next log refresh skips the fetch throttle. */
    private _bypassCodeForgeThrottle = false;
    private _pendingForceCodeForgeDetect = false;
    private readonly _logger?: LoggerChannel;
    private readonly _receiver: WebviewRpcReceiver<LogViewToHostMessage, LogViewHostToWebviewMessage>;
    private readonly _refreshQueue: CoalescingQueue;

    private _commits: readonly JjLogEntry[] = [];
    private _hasRepository: boolean;
    private _hasSettledState: boolean;
    private _repoChangeVersion = 0;
    private _errorMessage: string | undefined = undefined;
    private _selectedCommitIds: readonly string[] = [];
    private _highlightedCommitId: string | undefined = undefined;
    private _hiddenActions: readonly ToggleableCommitAction[] = [];
    private _theme: string;
    private _graphLabelAlignment: string;
    private _minChangeIdLength: number;

    private readonly _onDidUpdateCommits = new EventEmitter<readonly JjLogEntry[]>();
    public readonly onDidUpdateCommits: Event<readonly JjLogEntry[]> = this._onDidUpdateCommits.event;

    private readonly _onDidChangeSelection = new EventEmitter<readonly string[]>();
    public readonly onDidChangeSelection: Event<readonly string[]> = this._onDidChangeSelection.event;

    constructor(
        private _repo: JjRepository | undefined,
        private readonly _host: HostEnvironment,
        private readonly _options?: LogViewControllerOptions,
    ) {
        this._hasRepository = Boolean(_repo);
        this._hasSettledState = !_repo;
        this._logger = _options?.logger;
        this._theme = this._host.config.get<string>('logTheme', 'default');
        this._graphLabelAlignment = this._host.config.get<string>('graphLabelAlignment', 'aligned');
        this._minChangeIdLength = this._host.config.get<number>('minChangeIdLength', 1);

        this._refreshQueue = new CoalescingQueue(async () => {
            await this._doRefresh();
        });

        this._receiver = this._createRpcReceiver();
        if (_options?.messenger) {
            this._receiver.setMessenger(_options.messenger);
        }

        void this._loadStoredHiddenActions();

        this.bindRepo(this._repo);

        if (this._host.config.onDidChangeConfiguration) {
            this._disposables.push(
                this._host.config.onDidChangeConfiguration((e) => {
                    if (
                        e.affectsConfiguration('jj-view.logTheme') ||
                        e.affectsConfiguration('jj-view.graphLabelAlignment') ||
                        e.affectsConfiguration('jj-view.minChangeIdLength')
                    ) {
                        this.updateConfig({
                            theme: this._host.config.get<string>('logTheme', 'default'),
                            graphLabelAlignment: this._host.config.get<string>('graphLabelAlignment', 'aligned'),
                            minChangeIdLength: this._host.config.get<number>('minChangeIdLength', 1),
                        });
                    }
                }),
            );
        }
    }

    public get commits(): readonly JjLogEntry[] {
        return this._commits;
    }

    public get cachedCommits(): readonly JjLogEntry[] {
        return this._commits;
    }

    public get selectedCommitIds(): readonly string[] {
        return this._selectedCommitIds;
    }

    public get highlightedCommitId(): string | undefined {
        return this._highlightedCommitId;
    }

    public get hiddenActions(): readonly ToggleableCommitAction[] {
        return this._hiddenActions;
    }

    public get theme(): string {
        return this._theme;
    }

    public get graphLabelAlignment(): string {
        return this._graphLabelAlignment;
    }

    public get minChangeIdLength(): number {
        return this._minChangeIdLength;
    }

    public get hasRepository(): boolean {
        return this._hasRepository;
    }

    public get errorMessage(): string | undefined {
        return this._errorMessage;
    }

    public get hasSettledState(): boolean {
        return this._hasSettledState;
    }

    public getState(): LogViewPayload {
        return {
            commits: [...this._commits],
            minChangeIdLength: this._minChangeIdLength,
            theme: this._theme,
            graphLabelAlignment: this._graphLabelAlignment,
            hiddenActions: [...this._hiddenActions],
            hasRepository: this._hasRepository,
            ...(this._errorMessage !== undefined ? { errorMessage: this._errorMessage } : {}),
        };
    }

    public get repository(): JjRepository | undefined {
        return this._repo;
    }

    public set repository(repo: JjRepository | undefined) {
        if (this._disposed || this._repo === repo) {
            return;
        }
        this._repo = repo;
        this._repoChangeVersion++;
        this._hasRepository = Boolean(repo);
        this._hasSettledState = !repo;
        this._errorMessage = undefined;
        this._commits = [];
        this._codeForgeRefreshPromise = undefined;
        this._bypassCodeForgeThrottle = false;
        this._pendingForceCodeForgeDetect = false;
        this._selectedCommitIds = [];
        this._highlightedCommitId = undefined;
        this._updateSelectionContextKeys(this._selectedCommitIds);
        this.bindRepo(repo);
        void this.refresh('repoChanged');
    }

    public get jj(): JjService | undefined {
        return this._repo?.jj;
    }

    public setMessenger(messenger: WebviewPostMessageLike | undefined): void {
        this._receiver.setMessenger(messenger);
    }

    private bindRepo(repo: JjRepository | undefined): void {
        this._codeForgeDisposable?.dispose();
        this._codeForgeDisposable = undefined;

        if (!repo) {
            return;
        }

        const cf = repo.codeForge;
        const updateDisposable = cf.onDidUpdate(() => {
            if (this._commits.length > 0) {
                this.setCommits(this._commits);
            }
        });
        const refreshDisposable = cf.onRequestRefresh(() => {
            this._codeForgeFetchVersion++;
            this.refreshCodeForge().catch((e) => {
                this._logger?.error('[LogViewController] CodeForge refresh failed', toError(e));
            });
        });
        this._codeForgeDisposable = {
            dispose: () => {
                updateDisposable.dispose();
                refreshDisposable.dispose();
            },
        };

        // The service's constructor already ran a forced detection; a
        // non-forced call joins it if still in flight and is otherwise a no-op
        // inside the throttle window, instead of spawning `jj git remote list`
        // again on every attach.
        cf.detectActiveProvider().catch((e) => {
            this._logger?.error('Code forge detection failed', toError(e));
        });
    }

    public async handleMessage(rawMessage: unknown): Promise<boolean> {
        if (this._disposed) {
            return false;
        }
        return this._receiver.dispatch(rawMessage);
    }

    public async refresh(reason?: string): Promise<void> {
        if (this._disposed) {
            return;
        }
        const reasonStr = reason ? ` (reason: ${reason})` : '';
        this._logger?.info?.(`[LogViewController] Queuing refresh${reasonStr}...`);
        if (reason?.includes(MANUAL_REFRESH_REASON)) {
            this._bypassCodeForgeThrottle = true;
        }
        await this._refreshQueue.run();
    }

    private _isStaleRefresh(targetRepo: JjRepository, targetRepoVersion: number): boolean {
        return this._disposed || this._repo !== targetRepo || this._repoChangeVersion !== targetRepoVersion;
    }

    private _sendSettledUpdate(): void {
        if (this._disposed || !this._hasSettledState) {
            return;
        }
        this._receiver.sender.update(this.getState());
    }

    private async _doRefresh(): Promise<void> {
        if (this._disposed) {
            return;
        }
        // Consume the manual bypass up front so a concurrently queued manual refresh isn't
        // swallowed by an in-flight run, and restore it on any early exit before setCommits.
        const bypassThrottle = this._bypassCodeForgeThrottle;
        this._bypassCodeForgeThrottle = false;

        const targetRepo = this._repo;
        const targetRepoVersion = this._repoChangeVersion;
        if (!targetRepo) {
            if (bypassThrottle) {
                this._bypassCodeForgeThrottle = true;
            }
            this._logger?.info?.('[LogViewController] No repository. Clearing commits.');
            this._hasRepository = false;
            this._errorMessage = undefined;
            this.setCommits([]);
            return;
        }

        const jj = targetRepo.jj;
        const targetRepoPath = targetRepo.rootUri.fsPath;

        let codeForgeThrottled = false;
        try {
            const valid = await targetRepo.isValid({ force: true });
            if (this._isStaleRefresh(targetRepo, targetRepoVersion)) {
                this._logger?.info?.(
                    `[LogViewController] Repository changed during validation (was ${targetRepoPath}). Discarding stale refresh.`,
                );
                return;
            }

            if (!valid) {
                if (bypassThrottle) {
                    this._bypassCodeForgeThrottle = true;
                }
                this._logger?.info?.(`[LogViewController] ${targetRepoPath} is not valid. Clearing commits.`);
                this._hasRepository = false;
                this._errorMessage = undefined;
                this.setCommits([]);
                return;
            }

            if (bypassThrottle) {
                targetRepo.jj.clearConfigCache();
            }
            this._hasRepository = true;
            const start = performance.now();
            const commits = await jj.getLog({
                omitChanges: true,
                includeNearestVisibleAncestors: true,
            });

            if (this._isStaleRefresh(targetRepo, targetRepoVersion)) {
                this._logger?.info?.(
                    `[LogViewController] Repository changed during fetch (was ${targetRepoPath}). Discarding stale log.`,
                );
                return;
            }

            this._errorMessage = undefined;
            // Decided before setCommits() so a throttled refresh doesn't bump the fetch version.
            codeForgeThrottled = !bypassThrottle && targetRepo.codeForge.isWithinMinRefreshInterval();
            this.setCommits(commits, { codeForgeThrottled });

            const duration = performance.now() - start;
            this._logger?.info?.(
                `[timing] [LogView] refresh took ${duration.toFixed(0)}ms (${commits.length} commits)`,
            );
        } catch (e) {
            if (this._isStaleRefresh(targetRepo, targetRepoVersion)) {
                this._logger?.info?.(
                    `[LogViewController] Repository changed during failed fetch (was ${targetRepoPath}). Discarding error.`,
                );
                return;
            }
            if (bypassThrottle) {
                this._bypassCodeForgeThrottle = true;
            }
            this._hasRepository = true;
            this._hasSettledState = true;
            this._errorMessage = getErrorMessage(e).trim() || t('Failed to load Jujutsu log');
            this._logger?.error('[LogViewController] Failed to fetch log', toError(e));
            this._receiver.sender.update(this.getState());
            return;
        }

        if (codeForgeThrottled) {
            this._logger?.info?.(
                '[LogViewController] Deferring code forge fetch until codeForge.minRefreshIntervalSeconds elapses',
            );
            targetRepo.codeForge.scheduleDeferredRefresh();
            return;
        }

        this.refreshCodeForge({ bypassThrottle }).catch((e) => {
            this._logger?.error('[LogViewController] Background refreshCodeForge failed', toError(e));
        });
    }

    /** `codeForgeThrottled`: don't make an in-flight refreshCodeForge() run again for these commits. */
    public setCommits(commits: readonly JjLogEntry[], options?: { codeForgeThrottled?: boolean }): void {
        if (this._disposed) {
            return;
        }
        if (commits !== this._commits && !options?.codeForgeThrottled) {
            this._codeForgeFetchVersion++;
        }
        const enrichedCommits = commits.map((c) => ({ ...c }));
        const cf = this._repo?.codeForge;
        if (cf?.isEnabled) {
            cf.populateCodeForgeInfo(enrichedCommits);
        }

        this._commits = enrichedCommits;
        this._hasSettledState = true;
        this._updateSelectionContextKeys(this._selectedCommitIds);

        this._onDidUpdateCommits.fire(enrichedCommits);

        this._receiver.sender.update(this.getState());
    }

    private _updateSelectionContextKeys(selectedCommitIds: readonly string[], hasImmutableSelection?: boolean): void {
        const count = selectedCommitIds.length;
        const selectedCommits = this._commits.filter((c) => selectedCommitIds.includes(c.change_id));
        const containsImmutable = hasImmutableSelection ?? selectedCommits.some((c) => c.is_immutable);

        const allowAbandon = count > 0 && !containsImmutable;
        const allowMerge = count > 1;
        const allowNewBefore = count > 0 && !containsImmutable;

        let parentMutable = false;
        if (count === 1 && selectedCommits.length === 1) {
            parentMutable = canAbsorbCommit(selectedCommits[0]);
        }

        this._host.commands.setContextKey(JjContextKey.SelectionAllowAbandon, allowAbandon);
        this._host.commands.setContextKey(JjContextKey.SelectionAllowMerge, allowMerge);
        this._host.commands.setContextKey(JjContextKey.SelectionAllowNewBefore, allowNewBefore);
        this._host.commands.setContextKey(JjContextKey.SelectionParentMutable, parentMutable);
    }

    public setSelectedCommits(commitIds: readonly string[], hasImmutableSelection?: boolean): void {
        this._applySelection(commitIds, hasImmutableSelection, /* syncWebview= */ true);
    }

    /**
     * Updates the host-side selection state.
     *
     * `syncWebview` must be false when the change originated from the webview
     * itself (a `selectionChange` message). The webview's `setSelection` handler
     * replies with its own `selectionChange`, so echoing a webview-originated
     * selection back creates a ping-pong: when the user changes the selection
     * twice within one IPC round-trip (e.g. click then Ctrl+click), the stale
     * echo of the first selection overwrites the newer one in the webview, which
     * echoes it back again, and the two sides keep flipping between selections.
     */
    private _applySelection(
        commitIds: readonly string[],
        hasImmutableSelection: boolean | undefined,
        syncWebview: boolean,
    ): void {
        if (
            this._selectedCommitIds.length === commitIds.length &&
            this._selectedCommitIds.every((id, idx) => id === commitIds[idx])
        ) {
            this._updateSelectionContextKeys(this._selectedCommitIds, hasImmutableSelection);
            return;
        }

        this._selectedCommitIds = [...commitIds];
        this._updateSelectionContextKeys(this._selectedCommitIds, hasImmutableSelection);

        if (this._disposed) {
            return;
        }

        this._onDidChangeSelection.fire(this._selectedCommitIds);

        if (syncWebview) {
            this._receiver.sender.setSelection({ ids: [...commitIds] });
        }
    }

    public setHighlightedCommit(changeId: string | undefined): void {
        if (this._highlightedCommitId === changeId) {
            return;
        }

        this._highlightedCommitId = changeId;

        if (this._disposed) {
            return;
        }

        this._receiver.sender.setHighlight({ changeId });
    }

    private async _loadStoredHiddenActions(): Promise<void> {
        const storedHidden =
            (await this._host.storage.get<string[]>(LogViewController.HIDDEN_ACTIONS_STORAGE_KEY, [])) ?? [];
        if (!this._disposed) {
            this.setHiddenActions(storedHidden);
        }
    }

    public setHiddenActions(hiddenActions: readonly string[]): void {
        const validActions = hiddenActions.filter((a): a is ToggleableCommitAction =>
            (TOGGLEABLE_COMMIT_ACTIONS as readonly string[]).includes(a),
        );

        this._hiddenActions = validActions;
        this._updateActionContextKeys();

        if (this._disposed) {
            return;
        }

        this._receiver.sender.updateHiddenActions({ hiddenActions: [...validActions] });
    }

    public getHiddenActions(): string[] {
        return Array.from(this._hiddenActions);
    }

    public toggleAction(actionId: string): readonly ToggleableCommitAction[] {
        const validAction = actionId as ToggleableCommitAction;
        if (!TOGGLEABLE_COMMIT_ACTIONS.includes(validAction)) {
            return this._hiddenActions;
        }

        const next = this._hiddenActions.includes(validAction)
            ? this._hiddenActions.filter((a) => a !== validAction)
            : [...this._hiddenActions, validAction];

        this.setHiddenActions(next);
        this._host.storage.update(LogViewController.HIDDEN_ACTIONS_STORAGE_KEY, next);
        return next;
    }

    public updateConfig(config: { theme?: string; graphLabelAlignment?: string; minChangeIdLength?: number }): void {
        if (config.theme !== undefined) {
            this._theme = config.theme;
        }
        if (config.graphLabelAlignment !== undefined) {
            this._graphLabelAlignment = config.graphLabelAlignment;
        }
        if (config.minChangeIdLength !== undefined) {
            this._minChangeIdLength = config.minChangeIdLength;
        }

        this._sendSettledUpdate();
    }

    public setTheme(theme: string): void {
        this._theme = theme;
        this._sendSettledUpdate();
    }

    public setGraphLabelAlignment(alignment: string): void {
        this._graphLabelAlignment = alignment;
        this._sendSettledUpdate();
    }

    public refreshSettings(): void {
        const theme = this._host.config.get<string>('logTheme', 'default');
        const alignment = this._host.config.get<string>('graphLabelAlignment', 'aligned');
        const minLength = this._host.config.get<number>('minChangeIdLength', 1);

        let changed = false;
        if (this._theme !== theme) {
            this._theme = theme;
            changed = true;
        }
        if (this._graphLabelAlignment !== alignment) {
            this._graphLabelAlignment = alignment;
            changed = true;
        }
        if (this._minChangeIdLength !== minLength) {
            this._minChangeIdLength = minLength;
            changed = true;
        }

        if (changed) {
            this.refresh('settingsChanged').catch((e) => {
                this._logger?.error('[LogViewController] Background refresh on settings change failed', toError(e));
            });
        }
    }

    public updateTheme(theme: string): void {
        this._theme = theme;
        this._sendSettledUpdate();
    }

    private _codeForgeFetchVersion = 0;

    public async refreshCodeForge(options?: { bypassThrottle?: boolean }): Promise<void> {
        if (this._disposed || this._commits.length === 0) {
            return;
        }
        const bypassThrottle = options?.bypassThrottle ?? true;
        const cf = this._repo?.codeForge;
        if (!cf) {
            return;
        }
        if (bypassThrottle && !cf.isEnabled) {
            this._pendingForceCodeForgeDetect = true;
        }
        if (this._codeForgeRefreshPromise) {
            return this._codeForgeRefreshPromise;
        }

        const promise = (async () => {
            let lastRunVersion = -1;
            let iterations = 0;
            const maxIterations = 3;
            while (
                !this._disposed &&
                this._repo?.codeForge === cf &&
                iterations < maxIterations &&
                (lastRunVersion !== this._codeForgeFetchVersion || (!cf.isEnabled && this._pendingForceCodeForgeDetect))
            ) {
                iterations++;
                const forceDetect = this._pendingForceCodeForgeDetect;
                this._pendingForceCodeForgeDetect = false;
                if (!cf.isEnabled) {
                    await cf.detectActiveProvider(forceDetect);
                    if (this._disposed || this._repo?.codeForge !== cf) {
                        return;
                    }
                    if (!cf.isEnabled) {
                        if (this._pendingForceCodeForgeDetect) {
                            continue;
                        }
                        return;
                    }
                } else {
                    this._pendingForceCodeForgeDetect = false;
                }
                lastRunVersion = this._codeForgeFetchVersion;
                await this._executeCodeForgeRefresh(cf);
            }
        })().finally(() => {
            this._pendingForceCodeForgeDetect = false;
            if (this._codeForgeRefreshPromise === promise) {
                this._codeForgeRefreshPromise = undefined;
            }
        });
        this._codeForgeRefreshPromise = promise;
        return promise;
    }

    private async _executeCodeForgeRefresh(cf: CodeForgeService): Promise<void> {
        if (this._disposed || this._repo?.codeForge !== cf || this._commits.length === 0) {
            return;
        }
        try {
            cf.startPolling();
            const start = performance.now();
            await cf.ensureFreshStatuses(
                this._commits.map((c) => ({
                    commitId: c.commit_id ?? '',
                    changeId: c.change_id,
                    description: c.description,
                    bookmarks: c.bookmarks.filter((b) => !b.remote).map((b) => b.name),
                    changes: c.changes,
                })),
            );

            const duration = performance.now() - start;
            this._logger?.info?.(
                `[timing] [CodeForge] refresh took ${duration.toFixed(0)}ms (${this._commits.length} commits)`,
            );
        } catch (e) {
            this._logger?.error('[LogViewController] CodeForge refresh failed', toError(e));
        }
    }

    public handlePanelClosed(changeId: string): void {
        this._receiver.sender.panelClosed({ changeId });
    }

    private _updateActionContextKeys(): void {
        const hiddenSet = new Set(this._hiddenActions);
        for (const actionId of TOGGLEABLE_COMMIT_ACTIONS) {
            const key = `jj.commitActionVisible.${actionId}`;
            const value = !hiddenSet.has(actionId);
            this._host.commands.setContextKey(key, value);
        }
    }

    private async executeJjMutation(
        progressTitle: string,
        failureMessage: string,
        operation: (jj: JjService) => Promise<unknown>,
    ): Promise<void> {
        const jj = this.jj;
        if (!jj) {
            return;
        }
        try {
            await this._host.ui.withProgress(progressTitle, async () => {
                await operation(jj);
            });
            await this.refresh('mutationComplete');
            await this._repo?.refresh({ reason: 'mutationComplete' });
        } catch (err) {
            await showJjError(this._host.ui, err, failureMessage, jj, this._logger);
        }
    }

    private _createRpcReceiver(): WebviewRpcReceiver<LogViewToHostMessage, LogViewHostToWebviewMessage> {
        return createWebviewRpcReceiver<LogViewToHostMessage, LogViewHostToWebviewMessage>(
            LogViewToHostMessageSchema,
            {
                webviewLoaded: async () => {
                    await this.refresh('webviewLoaded');
                },
                openCodeForge: async (msg) => {
                    if (!msg.url) {
                        return;
                    }
                    try {
                        const parsed = new URL(msg.url);
                        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                            await this._host.nav.openExternal(Uri.parse(msg.url));
                        } else {
                            this._logger?.error(`[LogViewController] Blocked insecure scheme: ${parsed.protocol}`);
                        }
                    } catch (e) {
                        this._logger?.error(`[LogViewController] Invalid URL: ${msg.url}`, toError(e));
                    }
                },
                newChild: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.new', msg);
                },
                squash: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.squashRevisionIntoParent', msg);
                },
                edit: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.edit', msg);
                },
                select: async (msg) => {
                    if (!this.jj) {
                        return;
                    }
                    const details = await this.jj.showDetails(msg.changeId);
                    // biome-ignore lint/suspicious/noControlCharactersInRegex: Standard regex for stripping ANSI escape codes
                    const cleanDetails = details.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
                    await this._host.commands.executeCommand('jj-view.showDetails', cleanDetails);
                },
                undo: async () => {
                    await this._host.commands.executeCommand('jj-view.undo');
                },
                redo: async () => {
                    await this._host.commands.executeCommand('jj-view.redo');
                },
                abandon: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.abandon', msg);
                },
                getDetails: async (msg) => {
                    const targetRepo = this._repo;
                    if (!targetRepo) {
                        return;
                    }
                    const trimmedId = msg.changeId.trim();
                    if (trimmedId === 'root()') {
                        return;
                    }
                    const cached = this._commits.find((c) => c.change_id === trimmedId);
                    if (cached) {
                        if (isRootCommit(cached)) {
                            return;
                        }
                    } else {
                        const targetRepoVersion = this._repoChangeVersion;
                        try {
                            const [entry] = await targetRepo.jj.getLog({
                                revision: trimmedId,
                                limit: 1,
                                omitChanges: true,
                            });
                            if (this._isStaleRefresh(targetRepo, targetRepoVersion)) {
                                return;
                            }
                            if (entry && isRootCommit(entry)) {
                                return;
                            }
                        } catch {
                            if (this._isStaleRefresh(targetRepo, targetRepoVersion)) {
                                return;
                            }
                        }
                    }
                    await this._host.nav.openCommitDetails(
                        targetRepo.rootUri,
                        msg.changeId,
                        msg.changeIdShortest,
                        msg.isDivergent,
                        msg.changeIdOffset,
                    );
                },
                new: async () => {
                    await this._host.commands.executeCommand('jj-view.new');
                },
                newBefore: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.newBefore', ...(msg.changeIds || []));
                },
                newAfter: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.newAfter', ...(msg.changeIds || []));
                },
                resolve: async (msg) => {
                    await this.executeJjMutation(
                        t('Resolving conflict...'),
                        t('Failed to resolve conflict'),
                        async (jj) => {
                            await jj.resolve(msg.path);
                        },
                    );
                },
                moveBookmark: async (msg) => {
                    if (!msg.bookmark || !msg.targetChangeId) {
                        return;
                    }
                    await this.executeJjMutation(t('Moving bookmark...'), t('Failed to move bookmark'), (jj) =>
                        jj.moveBookmark(msg.bookmark, msg.targetChangeId),
                    );
                },
                rebaseCommit: async (msg) => {
                    const source = msg.sourceChangeId.trim();
                    const target = msg.targetChangeId.trim();
                    if (!source || !target || source === target) {
                        return;
                    }
                    const options: RebaseOptions = {
                        target,
                        placement: msg.placement,
                        mode: msg.mode,
                    };
                    await this.executeJjMutation(t('Rebasing...'), t('Failed to rebase'), (jj) =>
                        jj.rebase(source, options),
                    );
                },
                squashCommit: async (msg) => {
                    if (!msg.sourceChangeId || !msg.targetChangeId || msg.sourceChangeId === msg.targetChangeId) {
                        return;
                    }
                    const options =
                        msg.mode === 'onto'
                            ? { ontoRevision: msg.targetChangeId }
                            : { intoRevision: msg.targetChangeId };
                    await this.executeJjMutation(t('Squashing...'), t('Failed to squash'), (jj) =>
                        jj.squashRevision({ revision: msg.sourceChangeId, ...options }),
                    );
                },
                duplicateCommit: async (msg) => {
                    if (!msg.sourceChangeId || msg.sourceChangeId === msg.targetChangeId) {
                        return;
                    }
                    await this.executeJjMutation(t('Duplicating...'), t('Failed to duplicate'), (jj) =>
                        jj.duplicate(msg.sourceChangeId, msg.targetChangeId ? { onto: msg.targetChangeId } : {}),
                    );
                },
                mergeCommit: async (msg) => {
                    if (!msg.sourceChangeId || !msg.targetChangeId || msg.sourceChangeId === msg.targetChangeId) {
                        return;
                    }
                    await this.executeJjMutation(
                        t('Creating merge commit...'),
                        t('Failed to create merge commit'),
                        (jj) => jj.new({ parents: [msg.sourceChangeId, msg.targetChangeId] }),
                    );
                },
                upload: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.upload', { ...msg, mode: 'auto' });
                },
                compareWithUploaded: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.compareWithUploaded', msg.changeId);
                },
                showComments: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.showComments', msg.changeId);
                },
                setContextKey: async (msg) => {
                    await this._host.commands.setContextKey(msg.key, msg.value);
                },
                contextMenu: async (msg) => {
                    await this._host.commands.executeCommand('jj-view.contextMenu', msg);
                },
                selectionChange: async (msg) => {
                    const hasImmutable = Boolean(msg.hasImmutableSelection);
                    this._applySelection(msg.commitIds, hasImmutable, /* syncWebview= */ false);
                    this._options?.onSelectionChange?.(msg.commitIds);
                },
            },
            {
                logger: this._logger,
                getState: () => (this._hasSettledState ? this.getState() : undefined),
                maxQueueSize: 0,
            },
        );
    }

    public dispose(): void {
        this._disposed = true;
        this._codeForgeRefreshPromise = undefined;
        this._codeForgeDisposable?.dispose();
        for (const d of this._disposables) {
            d.dispose();
        }
        this._disposables.length = 0;
        this._onDidUpdateCommits.dispose();
        this._onDidChangeSelection.dispose();
        this._receiver.dispose();
    }
}
