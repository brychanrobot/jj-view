/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { CoalescingQueue } from '../../utils/coalescing-queue';
import { toError } from '../../utils/error-utils';
import type { LoggerChannel } from '../../utils/output-channel';
import { computeUnuploadedComparison } from '../commands/compare-with-uploaded';
import { type Disposable, type Event, EventEmitter } from '../host/events';
import type { HostEnvironment } from '../host/host-environment';
import {
    type CommitDetailsHostToWebviewMessage,
    type CommitDetailsPayload,
    type CommitDetailsToHostMessage,
    CommitDetailsToHostMessageSchema,
} from '../host/ipc/commit-details-schemas';
import { showJjError } from '../host/ui-helpers';
import {
    createWebviewRpcReceiver,
    type WebviewPostMessageLike,
    type WebviewRpcReceiver,
} from '../host/webview-rpc-dispatcher';
import type { JjRepository } from '../jj-repository';
import type { JjLogEntry, JjStatusEntry } from '../jj-types';
import { t } from '../l10n';
import { normalizeRepoSeparators, pathIsAbsolute, pathNormalize, pathRelative, pathResolve } from '../path-utils';
import { createRepoFileUri, isInsideRelativePath } from '../uri-utils';

export interface CommitDetailsControllerOptions {
    logger?: LoggerChannel;
    onEditRecorded?: (edit: { undo: () => void; redo: () => void; label: string }) => void;
    openDiff?: (payload: {
        file: JjStatusEntry;
        changeId: string;
        isImmutable?: boolean;
        isWorkingCopy?: boolean;
        openBeside?: boolean;
    }) => Promise<void> | void;
    onClosePanel?: () => Promise<void> | void;
}

export class CommitDetailsController implements Disposable {
    private _disposed = false;
    private readonly _disposables: Disposable[] = [];
    private readonly _loadQueue: CoalescingQueue;
    private readonly _logger?: LoggerChannel;
    private readonly _receiver: WebviewRpcReceiver<CommitDetailsToHostMessage, CommitDetailsHostToWebviewMessage>;

    private _logEntry?: JjLogEntry;
    private _changes?: readonly JjStatusEntry[];
    private _isLoadingFiles = false;
    private _loadId = 0;
    private _draftDescription?: string;
    private _persistedDescription?: string;

    private _lastPushedText = '';
    private _lastPushedSelection = { start: 0, end: 0 };
    private _debounceTimer?: NodeJS.Timeout;
    private _pendingUpdate?: { newText: string; newSelection: { start: number; end: number } };
    private _currentSavePromise?: Promise<boolean>;
    private _nextSavePromise?: Promise<boolean>;
    private _descriptionModifiedFromRemote?: boolean;
    private _unuploadedFilePaths?: string[];
    private _activeComparison?: Promise<void>;

    private readonly _onDidUpdate = new EventEmitter<JjLogEntry>();
    public readonly onDidUpdate: Event<JjLogEntry> = this._onDidUpdate.event;

    private readonly _onDidClose = new EventEmitter<string>();
    public readonly onDidClose: Event<string> = this._onDidClose.event;

    constructor(
        public readonly changeId: string,
        public readonly repo: JjRepository | undefined,
        private readonly _host: HostEnvironment,
        private readonly _options?: CommitDetailsControllerOptions,
    ) {
        this._logger = _options?.logger;
        this._receiver = this._createRpcReceiver();
        this._loadQueue = new CoalescingQueue(async () => {
            await this._doLoad();
        });

        if (this.repo?.codeForge) {
            this._disposables.push(
                this.repo.codeForge.onDidUpdate(() => {
                    if (!this._disposed) {
                        void this.load();
                    }
                }),
            );
        }
    }

    public get isDisposed(): boolean {
        return this._disposed;
    }

    public get logEntry(): JjLogEntry | undefined {
        return this._logEntry;
    }

    public get activeComparison(): Promise<void> | undefined {
        return this._activeComparison;
    }

    public get changes(): readonly JjStatusEntry[] | undefined {
        return this._changes;
    }

    public get draftDescription(): string {
        return this._draftDescription ?? this._logEntry?.description ?? '';
    }

    public get persistedDescription(): string | undefined {
        return this._persistedDescription;
    }

    /** True while the draft differs from the last known persisted description. */
    public get hasUnsavedDraft(): boolean {
        return this._draftDescription !== undefined && this._draftDescription !== this._persistedDescription;
    }

    public async getInitialPayload(): Promise<CommitDetailsPayload | undefined> {
        if (!this.repo || this._disposed) {
            return undefined;
        }
        if (this._logEntry) {
            return this.getState();
        }
        try {
            const logs = await this.repo.jj.getLog({ revision: this.changeId, omitChanges: true });
            if (this._disposed || logs.length === 0) {
                return undefined;
            }
            const log = logs[0];
            this._logEntry = log;
            const previousPersisted = this._persistedDescription;
            const freshPersisted = (log.description || '').trim();
            const wasDirty = this._draftDescription !== undefined && this._draftDescription !== previousPersisted;
            this._persistedDescription = freshPersisted;
            if (!wasDirty) {
                this._draftDescription = freshPersisted;
                this._lastPushedText = freshPersisted;
            }
            this._isLoadingFiles = true;
            return this.getState();
        } catch (err) {
            this._logger?.debug?.(
                `[CommitDetailsController] Failed to get initial payload for ${this.changeId}: ${String(err)}`,
            );
            return undefined;
        }
    }

    public revert(): void {
        this.flushDebounce();
        this._draftDescription = this._persistedDescription;
        this._lastPushedText = this._persistedDescription ?? '';
        this._lastPushedSelection = { start: 0, end: 0 };
        const state = this.getState();
        if (state) {
            this._receiver.sender.update(state);
            this._receiver.sender.updateDescription({
                description: this._draftDescription ?? '',
                selectionStart: 0,
                selectionEnd: 0,
            });
        }
    }

    public getState(): CommitDetailsPayload | undefined {
        if (!this._logEntry) {
            return undefined;
        }
        const activeProvider = this.repo?.codeForge?.activeProvider;
        const isManaged = activeProvider?.isManagedBookmark;
        const rawBookmarks = this._logEntry.bookmarks || [];
        const bookmarks = isManaged
            ? rawBookmarks.filter((b) => !isManaged.call(activeProvider, b.name))
            : rawBookmarks;
        return {
            changeId: this.changeId,
            changeIdShortest: this._logEntry.change_id_shortest,
            isDivergent: this._logEntry.is_divergent,
            changeIdOffset: this._logEntry.change_id_offset,
            commitId: this._logEntry.commit_id,
            description: (this._persistedDescription ?? this._logEntry.description ?? '').trim(),
            unsavedDraft: this.hasUnsavedDraft ? this._draftDescription : undefined,
            files: this._changes ? [...this._changes] : [],
            isImmutable: this._logEntry.is_immutable,
            author: this._logEntry.author,
            committer: this._logEntry.committer,
            bookmarks,
            tags: this._logEntry.tags || [],
            isEmpty: this._logEntry.is_empty,
            isConflict: this._logEntry.conflict,
            minChangeIdLength: this._host.config.get<number>('minChangeIdLength', 1),
            theme: this._host.config.get<string>('logTheme', 'default'),
            titleWidthRuler: this._host.config.get<number | undefined>('commit.titleWidthRuler'),
            bodyWidthRuler: this._host.config.get<number | undefined>('commit.bodyWidthRuler'),
            formatDescriptionOnSave: this._host.config.get<boolean>('commit.formatDescriptionOnSave', false),
            isLoadingFiles: this._isLoadingFiles,
            codeForgeChange: this._logEntry.codeForgeChange,
            codeForgeNeedsUpload: this._logEntry.codeForgeNeedsUpload,
            descriptionModifiedFromRemote: this._descriptionModifiedFromRemote,
            unuploadedFilePaths: this._unuploadedFilePaths,
        };
    }

    public addMessenger(messenger: WebviewPostMessageLike): Disposable {
        const sub = this._receiver.addMessenger(messenger);
        let disposed = false;
        return {
            dispose: () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                sub.dispose();
                if (!this._receiver.hasMessengers) {
                    this._onDidClose.fire(this.changeId);
                }
            },
        };
    }

    public async handleMessage(rawMessage: unknown): Promise<boolean> {
        if (this._disposed) {
            return false;
        }
        return this._receiver.dispatch(rawMessage);
    }

    public async load(): Promise<JjLogEntry | undefined> {
        if (!this.repo || this._disposed) {
            return undefined;
        }

        await this._loadQueue.run();
        return this._logEntry;
    }

    private async _doLoad(): Promise<void> {
        if (!this.repo || this._disposed) {
            return;
        }

        const start = performance.now();
        const currentLoadId = ++this._loadId;
        this._isLoadingFiles = true;
        this._descriptionModifiedFromRemote = undefined;
        this._unuploadedFilePaths = undefined;

        let logs: JjLogEntry[];
        try {
            logs = await this.repo.jj.getLog({ revision: this.changeId, omitChanges: true });
        } catch (err) {
            if (this._disposed || currentLoadId !== this._loadId) {
                return;
            }
            this._logEntry = undefined;
            this._changes = undefined;
            this._isLoadingFiles = false;
            this._logger?.info?.(
                `[CommitDetailsController] Commit ${this.changeId} not found or failed to load: ${toError(err).message}`,
            );
            this._onDidClose.fire(this.changeId);
            return;
        }

        if (this._disposed || currentLoadId !== this._loadId) {
            return;
        }

        if (logs.length === 0) {
            this._logEntry = undefined;
            this._changes = undefined;
            this._isLoadingFiles = false;
            this._logger?.info?.(`[CommitDetailsController] Commit ${this.changeId} not found/deleted`);
            this._onDidClose.fire(this.changeId);
            return;
        }

        const log = logs[0];
        if (this.repo.codeForge) {
            this.repo.codeForge.populateCodeForgeInfo([log]);
        }
        this._logEntry = log;
        const previousPersisted = this._persistedDescription;
        const freshPersisted = (log.description || '').trim();
        const wasDirty = this._draftDescription !== undefined && this._draftDescription !== previousPersisted;
        this._persistedDescription = freshPersisted;

        if (!wasDirty) {
            this._draftDescription = freshPersisted;
            this._lastPushedText = freshPersisted;
        }

        this._onDidUpdate.fire(log);

        // Emit initial state with metadata immediately
        const initialState = this.getState();
        if (initialState) {
            this._receiver.sender.update(initialState);
        }

        try {
            // Step 2: Stream file changes once diff computation completes
            const rawChanges = await this.repo.jj.getChanges(this.changeId).catch(() => null);

            if (this._disposed || currentLoadId !== this._loadId) {
                return;
            }

            const changes = rawChanges || [];
            this._changes = changes;
            this._isLoadingFiles = false;

            const finalState = this.getState();
            if (finalState) {
                this._receiver.sender.update(finalState);
            }

            if (log.codeForgeChange?.status === 'NEW' && log.codeForgeChange.currentRevision && this.repo) {
                if (log.codeForgeChange.contentSynced === true) {
                    this._descriptionModifiedFromRemote = false;
                    this._unuploadedFilePaths = [];
                    const syncedState = this.getState();
                    if (syncedState) {
                        this._receiver.sender.update(syncedState);
                    }
                } else {
                    const comparisonPromise = this._refreshUnuploadedComparison(currentLoadId, log, changes);
                    this._activeComparison = comparisonPromise;
                    void comparisonPromise.finally(() => {
                        if (this._activeComparison === comparisonPromise) {
                            this._activeComparison = undefined;
                        }
                    });
                }
            }

            const duration = performance.now() - start;
            this._logger?.info?.(
                `[timing] [CommitDetails] refresh took ${duration.toFixed(0)}ms (${changes.length} files)`,
            );
        } catch (err) {
            this._isLoadingFiles = false;
            this._logger?.error(`[CommitDetailsController] Failed to load changes for ${this.changeId}`, toError(err));
        }
    }

    private async _refreshUnuploadedComparison(
        loadId: number,
        logEntry: JjLogEntry,
        changes: readonly JjStatusEntry[],
    ): Promise<void> {
        if (!this.repo || this._disposed || loadId !== this._loadId) {
            return;
        }
        try {
            const comparison = await computeUnuploadedComparison(this.repo, this.changeId, {
                logEntry,
                localChanges: changes,
            });
            if (this._disposed || loadId !== this._loadId) {
                return;
            }
            this._descriptionModifiedFromRemote = comparison.descriptionModified;
            this._unuploadedFilePaths = comparison.unuploadedFilePaths;
            const updatedState = this.getState();
            if (updatedState) {
                this._receiver.sender.update(updatedState);
            }
        } catch (err: unknown) {
            this._logger?.debug?.(
                `[CommitDetailsController] Unuploaded comparison skipped for ${this.changeId}: ${toError(err).message}`,
            );
        }
    }

    public updateDraft(newText: string, selection: { start: number; end: number } = { start: 0, end: 0 }): void {
        if (this._disposed) {
            return;
        }
        this._draftDescription = newText;

        if (this._debounceTimer) {
            clearTimeout(this._debounceTimer);
        }

        this._pendingUpdate = { newText, newSelection: selection };
        this._debounceTimer = setTimeout(() => {
            this.flushDebounce();
        }, 200);
    }

    public flushDebounce(): void {
        if (!this._pendingUpdate) {
            return;
        }

        if (this._debounceTimer) {
            clearTimeout(this._debounceTimer);
            this._debounceTimer = undefined;
        }

        const { newText, newSelection } = this._pendingUpdate;
        this._pendingUpdate = undefined;

        if (newText === this._lastPushedText) {
            return;
        }

        const oldText = this._lastPushedText;
        const oldSelection = this._lastPushedSelection;

        this._options?.onEditRecorded?.({
            label: t('Edit Description'),
            undo: () => {
                this.applyUndoRedo(oldText, oldSelection);
            },
            redo: () => {
                this.applyUndoRedo(newText, newSelection);
            },
        });

        this._lastPushedText = newText;
        this._lastPushedSelection = newSelection;

        if (newText === this._persistedDescription) {
            this._host.commands.executeCommand('workbench.action.files.save');
        }
    }

    public applyUndoRedo(text: string, selection: { start: number; end: number }): void {
        if (this._disposed) {
            return;
        }
        this.flushDebounce();
        this._lastPushedText = text;
        this._lastPushedSelection = selection;
        this._draftDescription = text;

        this._receiver.sender.updateDescription({
            description: text,
            selectionStart: selection.start,
            selectionEnd: selection.end,
        });
    }

    public save(finalDescription?: string): Promise<boolean> {
        if (this._disposed || !this._logEntry) {
            return Promise.resolve(false);
        }

        if (finalDescription !== undefined) {
            this._draftDescription = finalDescription;
        }

        if (this._nextSavePromise) {
            return this._nextSavePromise;
        }

        if (this._currentSavePromise) {
            this._nextSavePromise = this._currentSavePromise
                .catch(() => false)
                .then(() => {
                    this._nextSavePromise = undefined;
                    // Promote the queued run to _currentSavePromise before executing so
                    // flushPendingSave() always observes in-flight queued saves.
                    const run = this._executeSave().finally(() => {
                        if (this._currentSavePromise === run) {
                            this._currentSavePromise = undefined;
                        }
                    });
                    this._currentSavePromise = run;
                    return run;
                });
            return this._nextSavePromise;
        }

        const initial = this._executeSave().finally(() => {
            if (this._currentSavePromise === initial) {
                this._currentSavePromise = undefined;
            }
        });
        this._currentSavePromise = initial;
        return initial;
    }

    /**
     * Flushes any pending debounced description edit and awaits completion of any in-flight
     * or unsaved description change before a history-mutating operation runs on this commit.
     */
    public async flushPendingSave(): Promise<boolean> {
        if (this._disposed) {
            return false;
        }
        this.flushDebounce();
        while (this._currentSavePromise || this._nextSavePromise) {
            const pending = this._nextSavePromise ?? this._currentSavePromise;
            if (!pending) {
                break;
            }
            const ok = await pending.catch(() => false);
            if (!ok || this._disposed) {
                return false;
            }
        }
        this.flushDebounce();
        if (!this._disposed && this._logEntry && !this._logEntry.is_immutable && this.hasUnsavedDraft) {
            return await this.save();
        }
        return true;
    }

    private async _executeSave(): Promise<boolean> {
        if (this._disposed || !this._logEntry) {
            return false;
        }
        this.flushDebounce();

        const descriptionToSave = this._draftDescription ?? this._logEntry?.description ?? '';
        const isSoftSave = descriptionToSave === this._persistedDescription;
        try {
            let savedDescription = descriptionToSave;
            if (!isSoftSave) {
                const commandArgs: unknown[] = [descriptionToSave, this.changeId];
                if (this.repo) {
                    commandArgs.push({ revision: this.changeId, rootUri: this.repo.rootUri });
                }
                const res = await this._host.commands.executeCommand('jj-view.setDescription', ...commandArgs);
                if (typeof res === 'string') {
                    savedDescription = res;
                } else if (res === false) {
                    this._receiver.sender.saveFailed();
                    return false;
                } else if (this.repo) {
                    await this.repo.jj.describe(descriptionToSave, this.changeId);
                    await this._host.commands.executeCommand('jj-view.refresh');
                }
            }

            if (this._logEntry) {
                this._logEntry = {
                    ...this._logEntry,
                    description: savedDescription,
                };
            }

            const hadConcurrentEdits = this._draftDescription !== descriptionToSave;

            if (!hadConcurrentEdits) {
                this._draftDescription = savedDescription;
                this._lastPushedText = savedDescription;
            }
            this._persistedDescription = savedDescription;

            this._receiver.sender.saveComplete({
                description: savedDescription,
                savedDraft: descriptionToSave,
            });

            if (hadConcurrentEdits) {
                this.flushDebounce();
                const currentDraft = this._draftDescription ?? '';
                const currentSelection = this._lastPushedSelection;
                queueMicrotask(() => {
                    if (this._disposed || this._draftDescription === this._persistedDescription) {
                        return;
                    }
                    this._options?.onEditRecorded?.({
                        label: t('Edit Description'),
                        undo: () => {
                            this.applyUndoRedo(savedDescription, { start: 0, end: 0 });
                        },
                        redo: () => {
                            this.applyUndoRedo(currentDraft, currentSelection);
                        },
                    });
                });
            }

            return true;
        } catch (err) {
            this._logger?.error(`[CommitDetailsController] Failed to save commit ${this.changeId}`, toError(err));
            this._receiver.sender.saveFailed();
            await showJjError(this._host.ui, err, t('Failed to save commit description'), this.repo?.jj, this._logger);
            return false;
        }
    }

    private _createRpcReceiver(): WebviewRpcReceiver<CommitDetailsToHostMessage, CommitDetailsHostToWebviewMessage> {
        return createWebviewRpcReceiver<CommitDetailsToHostMessage, CommitDetailsHostToWebviewMessage>(
            CommitDetailsToHostMessageSchema,
            {
                descriptionChanged: async (payload) => {
                    const newText = payload.description;
                    const newSelection = {
                        start: payload.selectionStart ?? 0,
                        end: payload.selectionEnd ?? 0,
                    };
                    this.updateDraft(newText, newSelection);
                },
                saveDescription: async (payload) => {
                    const newText = payload.description;
                    this._draftDescription = newText;
                    this.flushDebounce();
                    await this._host.commands.executeCommand('workbench.action.files.save');
                },
                openDiff: async (payload) => {
                    const { file, changeId, isImmutable, openBeside } = payload;
                    if (this._options?.openDiff) {
                        await this._options.openDiff({
                            file,
                            changeId,
                            isImmutable,
                            isWorkingCopy: this._logEntry?.is_current_working_copy,
                            openBeside,
                        });
                    }
                },
                openMultiDiff: async (payload) => {
                    await this._host.commands.executeCommand('jj-view.showMultiFileDiff', payload.changeId);
                },
                openCompareWithUploaded: async (payload) => {
                    await this._host.commands.executeCommand('jj-view.compareWithUploaded', payload.changeId);
                },
                splitFiles: async (payload) => {
                    const flushed = await this.flushPendingSave();
                    if (!flushed || this._disposed) {
                        return;
                    }
                    const commandId =
                        payload.placement === 'before' ? 'jj-view.splitFilesBefore' : 'jj-view.splitFilesAfter';
                    await this._host.commands.executeCommand(commandId, {
                        paths: payload.paths,
                        revision: payload.changeId || this.changeId,
                        ...(this.repo ? { rootUri: this.repo.rootUri } : {}),
                    });
                },
                openFileOnRemote: async (payload) => {
                    await this._executeRemoteFileCommand('jj-view.openFileOnRemote', payload);
                },
                copyRemoteFileUrl: async (payload) => {
                    await this._executeRemoteFileCommand('jj-view.copyRemoteFileUrl', payload);
                },
                openFileInWorkingCopy: async (payload) => {
                    if (this._disposed) {
                        return;
                    }
                    const resolved = this._resolveWorkspaceFile(payload.path);
                    if (!resolved) {
                        this._logger?.warn(
                            `[CommitDetailsController] Refused to open path outside workspace: ${payload.path}`,
                        );
                        return;
                    }
                    const hostFs = this._host.system?.fs;
                    if (hostFs) {
                        const exists = await hostFs.exists(resolved.fullPath);
                        if (this._disposed || !this.repo) {
                            return;
                        }
                        if (!exists) {
                            void this._host.ui.showWarning(
                                t('File does not exist in the working copy: {0}', resolved.relativePath),
                            );
                            return;
                        }
                    }
                    if (this._disposed || !this.repo) {
                        return;
                    }
                    const platform = this._host.system?.platform;
                    const fileUri = createRepoFileUri(this.repo.jj.workspaceRoot, resolved.relativePath, 'file', {
                        platform,
                    });
                    await this._host.nav.openFile(fileUri, { preview: true });
                },
                copyFilePath: async (payload) => {
                    if (this._disposed) {
                        return;
                    }
                    const resolved = this._resolveWorkspaceFile(payload.path);
                    if (!resolved) {
                        this._logger?.warn(
                            `[CommitDetailsController] Refused to copy path outside workspace: ${payload.path}`,
                        );
                        return;
                    }
                    await this._host.nav.copyToClipboard(resolved.fullPath);
                },
                copyRelativeFilePath: async (payload) => {
                    if (this._disposed) {
                        return;
                    }
                    const resolved = this._resolveWorkspaceFile(payload.path);
                    if (!resolved) {
                        this._logger?.warn(
                            `[CommitDetailsController] Refused to copy relative path outside workspace: ${payload.path}`,
                        );
                        return;
                    }
                    await this._host.nav.copyToClipboard(resolved.relativePath);
                },
                closePanel: async () => {
                    await this._options?.onClosePanel?.();
                },
            },
            {
                logger: this._logger,
                getState: () => this.getState(),
            },
        );
    }

    private _resolveWorkspaceFile(rawPath: string): { relativePath: string; fullPath: string } | undefined {
        if (!this.repo) {
            return undefined;
        }
        if (!rawPath.trim()) {
            return undefined;
        }
        const platform = this._host.system?.platform;
        const normalizedInput = normalizeRepoSeparators(rawPath, platform);
        if (pathIsAbsolute(normalizedInput, platform)) {
            return undefined;
        }
        const cleanRel = pathNormalize(normalizedInput, platform);
        if (!isInsideRelativePath(cleanRel, platform) || cleanRel === '.') {
            return undefined;
        }
        const workspaceRoot = this.repo.jj.workspaceRoot;
        const fullPath = pathResolve([workspaceRoot, cleanRel], platform);
        const relCheck = pathRelative(workspaceRoot, fullPath, platform);
        if (!isInsideRelativePath(relCheck, platform) || relCheck === '' || relCheck === '.') {
            return undefined;
        }
        return {
            relativePath: normalizeRepoSeparators(relCheck, platform),
            fullPath,
        };
    }

    private async _executeRemoteFileCommand(
        commandId: 'jj-view.openFileOnRemote' | 'jj-view.copyRemoteFileUrl',
        payload: { changeId: string; path: string; status?: string },
    ): Promise<void> {
        if (this._disposed) {
            return;
        }
        const revision = this._logEntry?.commit_id || payload.changeId || this.changeId;
        await this._host.commands.executeCommand(commandId, {
            filePath: payload.path,
            isRepoRelative: true,
            revision,
            fileStatus: payload.status,
            skipActiveSelection: true,
            ...(this.repo ? { rootUri: this.repo.rootUri } : {}),
        });
    }

    public dispose(): void {
        this._disposed = true;
        if (this._debounceTimer) {
            clearTimeout(this._debounceTimer);
            this._debounceTimer = undefined;
        }
        for (const d of this._disposables) {
            d.dispose();
        }
        this._disposables.length = 0;
        this._onDidUpdate.dispose();
        this._onDidClose.dispose();
        this._receiver.dispose();
    }
}
