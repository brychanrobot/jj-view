/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';
import { AsyncCache } from '../utils/async-cache';
import { Duration } from '../utils/duration';
import { LruCache } from '../utils/lru-cache';
import type { LoggerChannel } from '../utils/output-channel';
import type {
    ChangeStatusRequest,
    CodeForgeComment,
    CodeForgeCommentThread,
    CodeForgeProvider,
    GitRemote,
    StackCommitNode,
    StackSyncResult,
    UploadedFileRequest,
} from './code-forge-provider';
import {
    decodeBase64ToUint8Array,
    resolveLocalBranchComparisonScope,
    resolveLocalUploadedDetails,
    verifyLocalContentSync,
} from './code-forge-sync-utils';
import {
    CliForgeCommentSchema,
    CliForgeCommentThreadSchema,
    CliForgeDetectResultSchema,
    CliForgeFileContentResultSchema,
    CliForgeStackSyncResultSchema,
    CliForgeStatusRowSchema,
    CliForgeUploadResultSchema,
} from './custom-cli-forge-schemas';
import { type Event, EventEmitter } from './host/events';
import type { HostEnvironment } from './host/host-environment';
import type { JjService } from './jj-service';
import type { CodeForgeChangeInfo } from './jj-types';
import { t } from './l10n';

const DETECT_TIMEOUT_MS = 15_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const PREPARE_STACK_TIMEOUT_MS = 60_000;
const SYNC_STACK_TIMEOUT_MS = 180_000;
const UPLOAD_TIMEOUT_MS = 360_000;

interface CachedEntry {
    readonly info: CodeForgeChangeInfo;
    readonly localCommitId: string;
    readonly changeId: string;
    readonly bookmarks: readonly string[];
}

function computeThreadDraftMetrics(threads: CodeForgeCommentThread[]): {
    draftComments: number;
    draftResponses: number;
    addressedThreads: number;
    hasDraftResponses: boolean;
} {
    let draftComments = 0;
    let draftResponses = 0;
    let addressedThreads = 0;

    for (const thread of threads) {
        if (thread.comments[0]?.isDraft) {
            draftComments++;
        }
        let threadHasDraftReply = false;
        for (let i = 1; i < thread.comments.length; i++) {
            if (thread.comments[i]?.isDraft) {
                draftResponses++;
                threadHasDraftReply = true;
            }
        }
        if (threadHasDraftReply && !thread.isResolved) {
            addressedThreads++;
        }
    }

    return {
        draftComments,
        draftResponses,
        addressedThreads,
        hasDraftResponses: draftResponses > 0,
    };
}

function applyCommitMismatch(cached: CachedEntry, commitId?: string): CodeForgeChangeInfo {
    if (commitId && commitId !== cached.localCommitId && cached.info.status === 'NEW') {
        return {
            ...cached.info,
            contentSynced: cached.info.currentRevision === commitId,
            synced: false,
        };
    }
    return cached.info;
}

export class CustomCliForgeProvider implements CodeForgeProvider {
    public readonly priority = -10;

    private _id = 'custom';
    private _displayName: string | undefined;
    private _changeTerm: 'CL' | 'PR' | 'Change' = 'CL';
    private _uploadModel: 'revision' | 'branch' | 'branch-stack' = 'revision';
    private _managedBookmarkRegex?: RegExp;
    private _supportsStackSync = false;
    private workspaceRoot?: string;
    private cacheEpoch = 0;

    private readonly _onDidUpdate = new EventEmitter<void>();
    public readonly onDidUpdate: Event<void> = this._onDidUpdate.event;

    private readonly cacheByChangeId = new LruCache<string, CachedEntry>({ maxEntries: 1000 });
    private readonly cacheByBookmark = new LruCache<string, CachedEntry>({ maxEntries: 1000 });
    private readonly immutableCommitCache = new LruCache<string, CodeForgeChangeInfo | null>({ maxEntries: 2000 });
    private readonly commentsCache = new AsyncCache<string, CodeForgeCommentThread[]>({
        ttl: Duration.seconds(30),
        maxEntries: 150,
        keepStaleOnError: true,
    });
    private readonly uploadedFileContentCache = new AsyncCache<string, Uint8Array | undefined>({
        ttl: Duration.minutes(10),
        maxEntries: 200,
        keepStaleOnError: true,
    });

    constructor(
        private readonly host: HostEnvironment,
        private readonly outputChannel?: LoggerChannel,
    ) {}

    public get id(): string {
        return this._id;
    }

    public get displayName(): string {
        return this._displayName ?? t('Custom Forge');
    }

    public get changeTerm(): 'CL' | 'PR' | 'Change' {
        return this._changeTerm;
    }

    public get uploadModel(): 'revision' | 'branch' | 'branch-stack' {
        return this._uploadModel;
    }

    public get prepareStackedChanges(): ((stack: StackCommitNode[]) => Promise<void>) | undefined {
        if (!this._supportsStackSync) {
            return undefined;
        }
        return this.doPrepareStackedChanges;
    }

    public get syncStackedChanges(): ((stack: StackCommitNode[]) => Promise<StackSyncResult>) | undefined {
        if (!this._supportsStackSync) {
            return undefined;
        }
        return this.doSyncStackedChanges;
    }

    private getAdapterCommand(): string | undefined {
        const cmd = this.host.config.get<string>('codeForge.adapterCommand')?.trim();
        if (!cmd) {
            return undefined;
        }
        return cmd;
    }

    private resetDetectedMetadata(): void {
        this._id = 'custom';
        this._displayName = undefined;
        this._changeTerm = 'CL';
        this._uploadModel = 'revision';
        this._managedBookmarkRegex = undefined;
        this._supportsStackSync = false;
    }

    public async detect(workspaceRoot: string, _remotes?: GitRemote[]): Promise<boolean> {
        const adapterCommand = this.getAdapterCommand();
        if (!adapterCommand) {
            this.resetDetectedMetadata();
            return false;
        }

        const forge = this.host.system?.forge;
        if (!forge) {
            this.resetDetectedMetadata();
            return false;
        }

        if (this.workspaceRoot !== workspaceRoot) {
            this.clearCache();
            this.workspaceRoot = workspaceRoot;
        }

        try {
            const raw = await forge.request(
                adapterCommand,
                'detect',
                { workspaceRoot },
                { timeout: DETECT_TIMEOUT_MS },
            );
            const parsed = CliForgeDetectResultSchema.parse(raw);
            if (!parsed.detected) {
                this.resetDetectedMetadata();
                return false;
            }

            this._id = parsed.id;
            this._displayName = parsed.displayName;
            this._changeTerm = parsed.changeTerm;
            this._uploadModel = parsed.uploadModel;
            this._managedBookmarkRegex = parsed.managedBookmarkPattern
                ? new RegExp(parsed.managedBookmarkPattern)
                : undefined;
            this._supportsStackSync = parsed.supportsStackSync === true;
            this.outputChannel?.info(
                `[CustomCliForgeProvider] Detected ${parsed.displayName} (${parsed.id}) at ${workspaceRoot}`,
            );
            return true;
        } catch (err) {
            this.resetDetectedMetadata();
            this.outputChannel?.info(`[CustomCliForgeProvider] detect failed: ${err}`);
            return false;
        }
    }

    public isManagedBookmark(bookmarkName: string): boolean {
        if (!this._managedBookmarkRegex) {
            return false;
        }
        return this._managedBookmarkRegex.test(bookmarkName);
    }

    public getCachedChangeInfo(
        changeId?: string,
        _description?: string,
        bookmarks?: string[],
        commitId?: string,
    ): CodeForgeChangeInfo | undefined {
        if (commitId && this.immutableCommitCache.has(commitId)) {
            const cachedImm = this.immutableCommitCache.get(commitId);
            if (cachedImm === null) {
                return undefined;
            }
            return cachedImm;
        }

        const isBranchModel = this._uploadModel === 'branch' || this._uploadModel === 'branch-stack';
        if (isBranchModel && bookmarks && bookmarks.length > 0) {
            for (const bookmark of bookmarks) {
                const byBookmark = this.cacheByBookmark.get(bookmark);
                if (byBookmark) {
                    return applyCommitMismatch(byBookmark, commitId);
                }
            }
        }

        if (!changeId) {
            return undefined;
        }

        const cached = this.cacheByChangeId.get(changeId);
        if (!cached) {
            return undefined;
        }

        return applyCommitMismatch(cached, commitId);
    }

    public async fetchStatuses(changes: ChangeStatusRequest[], jj: JjService): Promise<boolean> {
        const adapterCommand = this.getAdapterCommand();
        if (!adapterCommand) {
            return false;
        }

        const forge = this.host.system?.forge;
        if (!forge) {
            return false;
        }

        if (!this.workspaceRoot) {
            this.workspaceRoot = jj.workspaceRoot;
        }

        const toFetch = changes.filter((c) => !this.immutableCommitCache.has(c.commitId));
        if (toFetch.length === 0) {
            return false;
        }

        const fetchEpoch = this.cacheEpoch;
        const targetWorkspace = jj.workspaceRoot;

        try {
            const raw = await forge.request(
                adapterCommand,
                'statuses',
                {
                    workspaceRoot: targetWorkspace,
                    revisions: toFetch.map((c) => c.commitId),
                },
                { timeout: DEFAULT_RPC_TIMEOUT_MS },
            );
            if (this.cacheEpoch !== fetchEpoch || this.workspaceRoot !== targetWorkspace) {
                return false;
            }
            const rows = z.array(CliForgeStatusRowSchema).parse(raw);

            const requestByCommitId = new Map(toFetch.map((c) => [c.commitId, c]));
            const isBranchModel = this.uploadModel === 'branch' || this.uploadModel === 'branch-stack';
            const stagedByChangeId = new Map<string, CachedEntry>();
            const stagedByBookmark = new Map<string, CachedEntry>();
            const deletedRows: Array<{
                row: z.infer<typeof CliForgeStatusRowSchema>;
                existing: CachedEntry | undefined;
                reqBookmarks: readonly string[];
            }> = [];
            const pendingRows: Array<{
                row: z.infer<typeof CliForgeStatusRowSchema>;
                newInfo: CodeForgeChangeInfo;
                existing: CachedEntry | undefined;
                reqBookmarks: readonly string[];
            }> = [];

            // Pass 1: parse all status rows into a staging overlay without exposing
            // half-populated entries (missing Tier-1 files/contentSynced) to UI readers.
            for (const row of rows) {
                const req = requestByCommitId.get(row.commitId);
                const reqBookmarks = req?.bookmarks ?? [];
                const existing = this.cacheByChangeId.get(row.changeId);
                if (!row.info) {
                    deletedRows.push({ row, existing, reqBookmarks });
                    continue;
                }

                let draftComments = existing?.info.draftComments;
                let draftResponses = existing?.info.draftResponses;
                let addressedThreads = existing?.info.addressedThreads;
                let hasDraftResponses = existing?.info.hasDraftResponses;

                if (row.info.hasDraftComments === true) {
                    const hasCachedDraftMetrics = (draftComments ?? 0) > 0 || (draftResponses ?? 0) > 0;
                    if (!hasCachedDraftMetrics) {
                        draftComments = 1;
                    }
                } else if (row.info.hasDraftComments === false) {
                    draftComments = 0;
                    draftResponses = 0;
                    addressedThreads = 0;
                    hasDraftResponses = false;
                }

                const newInfo: CodeForgeChangeInfo = {
                    id: row.info.id,
                    number: row.info.number ?? 0,
                    displayLabel: row.info.displayLabel ?? `${this.changeTerm} ${row.info.number ?? row.info.id}`,
                    providerName: this.displayName,
                    status: row.info.status ?? 'NEW',
                    submittable: row.info.submittable ?? false,
                    url: row.info.url,
                    unresolvedComments: row.info.unresolvedComments ?? 0,
                    draftComments,
                    draftResponses,
                    addressedThreads,
                    hasDraftResponses,
                    currentRevision: row.info.currentRevision,
                    remoteBaseRevision: row.info.remoteBaseRevision,
                    remoteBaseRefName: row.info.remoteBaseRefName,
                    remoteDescription: row.info.remoteDescription,
                    files: row.info.files,
                    contentSynced: row.info.contentSynced,
                    parentSynced: row.info.parentSynced,
                    synced: row.info.synced,
                    remoteParents: row.info.remoteParents,
                };

                const stagedEntry: CachedEntry = {
                    info: newInfo,
                    localCommitId: row.commitId,
                    changeId: row.changeId,
                    bookmarks: reqBookmarks,
                };
                stagedByChangeId.set(row.changeId, stagedEntry);
                if (isBranchModel) {
                    for (const bookmark of reqBookmarks) {
                        stagedByBookmark.set(bookmark, stagedEntry);
                    }
                }
                pendingRows.push({ row, newInfo, existing, reqBookmarks });
            }

            const batchScopeProvider: Pick<
                CodeForgeProvider,
                'uploadModel' | 'isManagedBookmark' | 'getCachedChangeInfo'
            > = {
                uploadModel: this.uploadModel,
                isManagedBookmark: (name) => this.isManagedBookmark(name),
                getCachedChangeInfo: (changeId, description, bookmarks, commitId) => {
                    if (isBranchModel && bookmarks) {
                        for (const bm of bookmarks) {
                            const staged = stagedByBookmark.get(bm);
                            if (staged) {
                                return applyCommitMismatch(staged, commitId);
                            }
                        }
                    }
                    if (changeId) {
                        const staged = stagedByChangeId.get(changeId);
                        if (staged) {
                            return applyCommitMismatch(staged, commitId);
                        }
                    }
                    return this.getCachedChangeInfo(changeId, description, bookmarks, commitId);
                },
            };

            // Pass 2: resolve Tier-1 uploaded file metadata and branch-scoped contentSynced.
            for (const { row, newInfo } of pendingRows) {
                const req = requestByCommitId.get(row.commitId);
                if (newInfo.status === 'NEW' && newInfo.currentRevision && newInfo.files === undefined) {
                    const localDetails = await resolveLocalUploadedDetails(newInfo, jj, this.uploadModel).catch(
                        () => undefined,
                    );
                    if (localDetails) {
                        newInfo.files = localDetails.files;
                        if (newInfo.remoteDescription === undefined && localDetails.remoteDescription !== undefined) {
                            newInfo.remoteDescription = localDetails.remoteDescription;
                        }
                    }
                }

                if (newInfo.contentSynced === undefined && newInfo.status === 'NEW' && newInfo.files !== undefined) {
                    let localBaseCommitId: string | undefined;
                    if (isBranchModel && newInfo.remoteBaseRevision && row.commitId !== newInfo.currentRevision) {
                        const [logEntry] = await jj
                            .getLog({ revision: row.commitId, limit: 1, omitChanges: true })
                            .catch(() => []);
                        if (logEntry) {
                            const scope = await resolveLocalBranchComparisonScope(
                                jj,
                                logEntry,
                                newInfo,
                                batchScopeProvider,
                                req?.changes,
                            );
                            localBaseCommitId = scope.localBaseCommitId;
                        }
                    }
                    newInfo.contentSynced = await verifyLocalContentSync({
                        commitId: row.commitId,
                        description: req?.description,
                        info: newInfo,
                        jj,
                        changes: req?.changes,
                        normalizeDescription: (desc) => desc.trim(),
                        localBaseCommitId,
                    });
                }

                if (
                    newInfo.synced === undefined &&
                    newInfo.contentSynced !== undefined &&
                    newInfo.parentSynced !== undefined
                ) {
                    newInfo.synced = newInfo.contentSynced && newInfo.parentSynced;
                }
            }

            // Re-verify invalidation epoch after all async enrichment before publishing.
            if (this.cacheEpoch !== fetchEpoch || this.workspaceRoot !== targetWorkspace) {
                return false;
            }

            let hasChanged = false;
            for (const { row, existing, reqBookmarks } of deletedRows) {
                if (existing) {
                    this.cacheByChangeId.delete(row.changeId);
                    for (const oldBm of existing.bookmarks) {
                        if (this.cacheByBookmark.get(oldBm)?.changeId === row.changeId) {
                            this.cacheByBookmark.delete(oldBm);
                        }
                    }
                    hasChanged = true;
                }
                if (isBranchModel) {
                    for (const bookmark of reqBookmarks) {
                        if (this.cacheByBookmark.has(bookmark)) {
                            this.cacheByBookmark.delete(bookmark);
                            hasChanged = true;
                        }
                    }
                }
            }

            for (const { row, newInfo, existing, reqBookmarks } of pendingRows) {
                if (
                    !existing ||
                    existing.localCommitId !== row.commitId ||
                    existing.info.id !== newInfo.id ||
                    existing.info.number !== newInfo.number ||
                    existing.info.displayLabel !== newInfo.displayLabel ||
                    existing.info.status !== newInfo.status ||
                    existing.info.currentRevision !== newInfo.currentRevision ||
                    existing.info.remoteBaseRevision !== newInfo.remoteBaseRevision ||
                    existing.info.remoteBaseRefName !== newInfo.remoteBaseRefName ||
                    existing.info.remoteDescription !== newInfo.remoteDescription ||
                    JSON.stringify(existing.info.files) !== JSON.stringify(newInfo.files) ||
                    JSON.stringify(existing.info.remoteParents) !== JSON.stringify(newInfo.remoteParents) ||
                    existing.info.contentSynced !== newInfo.contentSynced ||
                    existing.info.parentSynced !== newInfo.parentSynced ||
                    existing.info.synced !== newInfo.synced ||
                    existing.info.unresolvedComments !== newInfo.unresolvedComments ||
                    existing.info.draftComments !== newInfo.draftComments ||
                    existing.info.draftResponses !== newInfo.draftResponses ||
                    existing.info.addressedThreads !== newInfo.addressedThreads ||
                    existing.info.hasDraftResponses !== newInfo.hasDraftResponses ||
                    existing.info.submittable !== newInfo.submittable ||
                    existing.info.url !== newInfo.url
                ) {
                    hasChanged = true;
                }

                if (existing) {
                    for (const oldBm of existing.bookmarks) {
                        if (
                            !reqBookmarks.includes(oldBm) &&
                            this.cacheByBookmark.get(oldBm)?.changeId === row.changeId
                        ) {
                            this.cacheByBookmark.delete(oldBm);
                        }
                    }
                }

                const entry: CachedEntry = {
                    info: newInfo,
                    localCommitId: row.commitId,
                    changeId: row.changeId,
                    bookmarks: reqBookmarks,
                };
                this.cacheByChangeId.set(row.changeId, entry);
                if (isBranchModel) {
                    for (const bookmark of reqBookmarks) {
                        const prevOwner = this.cacheByBookmark.get(bookmark);
                        if (prevOwner && prevOwner.changeId !== row.changeId) {
                            this.cacheByChangeId.delete(prevOwner.changeId);
                            hasChanged = true;
                        }
                        this.cacheByBookmark.set(bookmark, entry);
                    }
                }
                if (newInfo.status === 'MERGED') {
                    this.immutableCommitCache.set(row.commitId, newInfo);
                }
            }

            if (hasChanged) {
                this._onDidUpdate.fire();
                return true;
            }
            return false;
        } catch (err) {
            this.outputChannel?.info(`[CustomCliForgeProvider] fetchStatuses failed: ${err}`);
            return false;
        }
    }

    public async uploadRevision(revision: string, jj: JjService): Promise<string> {
        const adapterCommand = this.getAdapterCommand();
        if (!adapterCommand) {
            throw new Error(t('Code forge adapter command is not configured.'));
        }

        const forge = this.host.system?.forge;
        if (!forge) {
            throw new Error(t('Host system is unavailable.'));
        }

        if (!this.workspaceRoot) {
            this.workspaceRoot = jj.workspaceRoot;
        }

        try {
            const raw = await jj.runMutationAction(() =>
                forge.request(
                    adapterCommand,
                    'upload',
                    { workspaceRoot: jj.workspaceRoot, revision },
                    { timeout: UPLOAD_TIMEOUT_MS },
                ),
            );
            return CliForgeUploadResultSchema.parse(raw).output;
        } finally {
            this.invalidateRevisionCaches(revision);
        }
    }

    private invalidateRevisionCaches(revision: string): void {
        this.cacheEpoch++;
        let matched = false;
        for (const [changeId, entry] of this.cacheByChangeId.entries()) {
            const matchesCommit =
                entry.localCommitId === revision || (revision.length >= 4 && entry.localCommitId.startsWith(revision));
            const matchesChange = changeId === revision || (revision.length >= 4 && changeId.startsWith(revision));
            const matchesCurrentRev =
                entry.info.currentRevision !== undefined &&
                (entry.info.currentRevision === revision ||
                    (revision.length >= 4 && entry.info.currentRevision.startsWith(revision)));
            if (matchesCommit || matchesChange || matchesCurrentRev) {
                matched = true;
                this.cacheByChangeId.delete(changeId);
                for (const bm of entry.bookmarks) {
                    if (this.cacheByBookmark.get(bm)?.changeId === changeId) {
                        this.cacheByBookmark.delete(bm);
                    }
                }
                this.immutableCommitCache.delete(entry.localCommitId);
                void this.commentsCache.delete(entry.info.id);
                void this.commentsCache.delete(changeId);
            }
        }
        if (!matched) {
            this.cacheByChangeId.clear();
            this.cacheByBookmark.clear();
            void this.commentsCache.clear();
        }
        this.immutableCommitCache.delete(revision);
        void this.commentsCache.delete(revision);
    }

    private readonly doPrepareStackedChanges = async (stack: StackCommitNode[]): Promise<void> => {
        if (stack.length <= 1) {
            return;
        }
        const adapterCommand = this.getAdapterCommand();
        const forge = this.host.system?.forge;
        if (!adapterCommand || !forge || !this.workspaceRoot) {
            return;
        }

        await forge.request(
            adapterCommand,
            'prepareStack',
            {
                workspaceRoot: this.workspaceRoot,
                stack: stack.map(({ commitId, changeId, bookmark }) => ({ commitId, changeId, bookmark })),
            },
            { timeout: PREPARE_STACK_TIMEOUT_MS },
        );
    };

    private readonly doSyncStackedChanges = async (stack: StackCommitNode[]): Promise<StackSyncResult> => {
        const empty: StackSyncResult = { created: [], retargeted: [], unchanged: [] };
        if (stack.length === 0) {
            return empty;
        }
        const adapterCommand = this.getAdapterCommand();
        if (!adapterCommand) {
            throw new Error(t('Code forge adapter command is not configured.'));
        }
        const forge = this.host.system?.forge;
        if (!forge || !this.workspaceRoot) {
            throw new Error(t('Host system is unavailable.'));
        }

        try {
            const raw = await forge.request(
                adapterCommand,
                'syncStack',
                {
                    workspaceRoot: this.workspaceRoot,
                    stack,
                },
                { timeout: SYNC_STACK_TIMEOUT_MS },
            );
            return CliForgeStackSyncResultSchema.parse(raw);
        } finally {
            this.cacheEpoch++;
            for (const node of stack) {
                const existing = this.cacheByChangeId.get(node.changeId) ?? this.cacheByBookmark.get(node.bookmark);
                if (existing) {
                    void this.commentsCache.delete(existing.info.id);
                    for (const bm of existing.bookmarks) {
                        if (this.cacheByBookmark.get(bm)?.changeId === existing.changeId) {
                            this.cacheByBookmark.delete(bm);
                        }
                    }
                }
                this.cacheByChangeId.delete(node.changeId);
                this.cacheByBookmark.delete(node.bookmark);
                this.immutableCommitCache.delete(node.commitId);
                void this.commentsCache.delete(node.changeId);
            }
        }
    };

    public async getCommentThreads(changeId: string, signal?: AbortSignal): Promise<CodeForgeCommentThread[]> {
        const adapterCommand = this.getAdapterCommand();
        if (!adapterCommand) {
            return [];
        }

        const forge = this.host.system?.forge;
        if (!forge || !this.workspaceRoot) {
            return [];
        }

        const workspaceRoot = this.workspaceRoot;
        const threads = await this.commentsCache.getOrFetch(changeId, async () => {
            if (signal?.aborted) {
                throw new Error('Operation aborted');
            }
            const raw = await forge.request(
                adapterCommand,
                'listComments',
                { workspaceRoot, changeId },
                { timeout: DEFAULT_RPC_TIMEOUT_MS, signal },
            );
            return z.array(CliForgeCommentThreadSchema).parse(raw);
        });

        this.updateCachedDraftMetrics(changeId, threads);
        return threads;
    }

    private updateCachedDraftMetrics(changeId: string, threads: CodeForgeCommentThread[]): void {
        const metrics = computeThreadDraftMetrics(threads);
        let updated = false;
        for (const [key, entry] of this.cacheByChangeId.entries()) {
            if (key === changeId || entry.info.id === changeId || String(entry.info.number) === changeId) {
                if (
                    entry.info.draftComments !== metrics.draftComments ||
                    entry.info.draftResponses !== metrics.draftResponses ||
                    entry.info.addressedThreads !== metrics.addressedThreads ||
                    entry.info.hasDraftResponses !== metrics.hasDraftResponses
                ) {
                    entry.info.draftComments = metrics.draftComments;
                    entry.info.draftResponses = metrics.draftResponses;
                    entry.info.addressedThreads = metrics.addressedThreads;
                    entry.info.hasDraftResponses = metrics.hasDraftResponses;
                    updated = true;
                }
            }
        }
        if (updated) {
            this._onDidUpdate.fire();
        }
    }

    public async replyToCommentThread(
        changeId: string,
        thread: CodeForgeCommentThread,
        body: string,
        resolved?: boolean,
    ): Promise<CodeForgeComment> {
        const adapterCommand = this.getAdapterCommand();
        if (!adapterCommand) {
            throw new Error(t('Code forge adapter command is not configured.'));
        }

        const forge = this.host.system?.forge;
        if (!forge || !this.workspaceRoot) {
            throw new Error(t('Host system is unavailable.'));
        }

        const params: Record<string, unknown> = {
            workspaceRoot: this.workspaceRoot,
            changeId,
            threadId: thread.id,
            body,
        };
        if (resolved !== undefined) {
            params.resolve = resolved;
        }

        const raw = await forge.request(adapterCommand, 'replyComment', params, {
            timeout: DEFAULT_RPC_TIMEOUT_MS,
        });
        const parsed = CliForgeCommentSchema.parse(raw);

        void this.commentsCache.delete(changeId);
        return parsed;
    }

    public async resolveCommentThread(
        changeId: string,
        thread: CodeForgeCommentThread,
        resolved: boolean,
    ): Promise<void> {
        const adapterCommand = this.getAdapterCommand();
        if (!adapterCommand) {
            throw new Error(t('Code forge adapter command is not configured.'));
        }

        const forge = this.host.system?.forge;
        if (!forge || !this.workspaceRoot) {
            throw new Error(t('Host system is unavailable.'));
        }

        await forge.request(
            adapterCommand,
            'resolveComment',
            {
                workspaceRoot: this.workspaceRoot,
                changeId,
                threadId: thread.id,
                resolved,
            },
            { timeout: DEFAULT_RPC_TIMEOUT_MS },
        );

        void this.commentsCache.delete(changeId);
    }

    public async getUploadedFileContent(request: UploadedFileRequest): Promise<Uint8Array | undefined> {
        const adapterCommand = this.getAdapterCommand();
        if (!adapterCommand) {
            return undefined;
        }
        const forge = this.host.system?.forge;
        if (!forge || !this.workspaceRoot) {
            return undefined;
        }

        const workspaceRoot = this.workspaceRoot;
        const cleanPath = request.filePath.replace(/^\/+/, '');
        const cacheKey = `${request.changeId}:${request.revisionId}:${cleanPath}:${request.blobSha ?? ''}`;
        return this.uploadedFileContentCache.getOrFetch(cacheKey, async () => {
            const params: Record<string, unknown> = {
                workspaceRoot,
                changeId: request.changeId,
                revision: request.revisionId,
                path: cleanPath,
            };
            if (request.blobSha) {
                params.blobSha = request.blobSha;
            }
            if (request.changeNumber !== undefined) {
                params.changeNumber = request.changeNumber;
            }

            const raw = await forge.request(adapterCommand, 'getFileContent', params, {
                timeout: DEFAULT_RPC_TIMEOUT_MS,
            });
            const parsed = CliForgeFileContentResultSchema.parse(raw);
            if (!parsed || parsed.found === false) {
                return undefined;
            }
            if (parsed.contentBase64 !== undefined) {
                return decodeBase64ToUint8Array(parsed.contentBase64);
            }
            if (parsed.encoding === 'base64' && parsed.content !== undefined) {
                return decodeBase64ToUint8Array(parsed.content);
            }
            if (parsed.content !== undefined) {
                return new TextEncoder().encode(parsed.content);
            }
            return undefined;
        });
    }

    public activate(): void {
        this.outputChannel?.info(`[CustomCliForgeProvider] Activated (${this._displayName})`);
    }

    public deactivate(): void {}

    public clearCache(): void {
        this.cacheEpoch++;
        this.cacheByChangeId.clear();
        this.cacheByBookmark.clear();
        this.immutableCommitCache.clear();
        void this.commentsCache.clear();
        void this.uploadedFileContentCache.clear();
    }

    public dispose(): void {
        this.clearCache();
        this._onDidUpdate.dispose();
    }
}
