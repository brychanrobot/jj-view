/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { LruCache } from '../utils/lru-cache';
import type { Disposable, Event } from './host/events';
import type { HostPlatform } from './host/host-system';
import type { JjRepository } from './jj-repository';
import type { JjRepositoryManager } from './jj-repository-manager';
import { toFsComparisonKey } from './path-utils';
import type { ScmSnapshot } from './scm-model';
import { type FileStatLike, getFsPathFromUri, getUriParams, Uri } from './uri-utils';
import { VirtualFsUriTracker } from './virtual-fs-uri-tracker';

export interface JjEditFsPendingWrite {
    revision: string;
    filePath: string;
    content: Uint8Array;
    uri: Uri;
    prevSize: number | undefined;
    resolve: () => void;
    reject: (err: unknown) => void;
}

export interface EditFsInvalidateOptions {
    readonly repoRoot?: string;
    readonly revisionCommitIds?: ReadonlyMap<string, string>;
}

export function buildRevisionCommitIdMap(snapshot: ScmSnapshot): Map<string, string> {
    const map = new Map<string, string>();
    const ambiguous = new Set<string>();
    const record = (key: string, commitId: string): void => {
        if (ambiguous.has(key)) {
            return;
        }
        const existing = map.get(key);
        if (existing !== undefined && existing !== commitId) {
            map.delete(key);
            ambiguous.add(key);
            return;
        }
        map.set(key, commitId);
    };

    if (snapshot.currentEntry?.commit_id) {
        record('@', snapshot.currentEntry.commit_id);
        if (snapshot.currentEntry.change_id) {
            record(snapshot.currentEntry.change_id, snapshot.currentEntry.commit_id);
        }
    }
    for (const ancestor of snapshot.ancestors) {
        if (ancestor.entry.change_id && ancestor.entry.commit_id) {
            record(ancestor.entry.change_id, ancestor.entry.commit_id);
        }
    }
    return map;
}

export function parseEditUri(uri: Uri, platform?: HostPlatform | string): { revision: string; filePath: string } {
    const params = getUriParams(uri);
    const revision = params.get('revision');
    if (!revision) {
        throw new Error('Missing revision in jj-edit URI');
    }
    const filePath = getFsPathFromUri(uri, platform);
    return { revision, filePath };
}

const WRITE_FLUSH_DEBOUNCE_MS = 100;
const BASE_MTIME = 1700000000000;
const MAX_CACHED_URI_ENTRIES = 500;

interface CachedUriStat {
    mtime: number;
    size: number;
}

export class JjEditFsService implements Disposable {
    private readonly _uriTracker: VirtualFsUriTracker;
    readonly onDidChangeFile: Event<Uri[]>;

    private _pendingWrites = new Map<string, JjEditFsPendingWrite[]>();
    private _activeWrites = new Map<string, JjEditFsPendingWrite[]>();
    private readonly _uriStats = new LruCache<string, CachedUriStat>({ maxEntries: MAX_CACHED_URI_ENTRIES });
    private readonly _uriWriteSeq = new LruCache<string, number>({ maxEntries: MAX_CACHED_URI_ENTRIES });
    private readonly _selfWrittenCommitIds = new LruCache<string, string>({ maxEntries: MAX_CACHED_URI_ENTRIES });
    private readonly _repoEpochs = new Map<string, number>();
    private _isFlushing = false;
    private _writeTimer: NodeJS.Timeout | undefined;
    private _globalEpoch = 0;
    private _nextSeq = 1;
    private _isDisposed = false;

    constructor(
        private readonly _repositoryManager: JjRepositoryManager,
        public onDidWrite?: (repo: JjRepository) => void,
    ) {
        this._uriTracker = new VirtualFsUriTracker(this._repositoryManager);
        this.onDidChangeFile = this._uriTracker.onDidChangeFile;
    }

    watch(uri: Uri): Disposable {
        if (this._isDisposed) {
            return { dispose: () => {} };
        }
        return this._uriTracker.watch(uri);
    }

    dispose(): void {
        this._isDisposed = true;
        if (this._writeTimer) {
            clearTimeout(this._writeTimer);
            this._writeTimer = undefined;
        }
        for (const writes of this._pendingWrites.values()) {
            for (const write of writes) {
                write.reject(new Error('JjEditFsService disposed'));
            }
        }
        for (const writes of this._activeWrites.values()) {
            for (const write of writes) {
                write.reject(new Error('JjEditFsService disposed'));
            }
        }
        this._pendingWrites.clear();
        this._activeWrites.clear();
        this._uriStats.clear();
        this._uriWriteSeq.clear();
        this._selfWrittenCommitIds.clear();
        this._repoEpochs.clear();
        this.onDidWrite = undefined;
        this._uriTracker.dispose();
    }

    private _getFallbackMtime(repoRoot?: string, platform?: HostPlatform | string): number {
        const repoEpoch = repoRoot ? (this._repoEpochs.get(toFsComparisonKey(repoRoot, platform)) ?? 0) : 0;
        return BASE_MTIME + Math.max(this._globalEpoch, repoEpoch);
    }

    private _matchesRepoRoot(repo: JjRepository, targetRepoRoot: string): boolean {
        const platform = repo.jj.system.platform;
        return toFsComparisonKey(repo.rootUri.fsPath, platform) === toFsComparisonKey(targetRepoRoot, platform);
    }

    private _bumpWriteSeq(uriKey: string): void {
        this._uriWriteSeq.set(uriKey, this._nextSeq++);
    }

    private _collectSuppressedKeys(options?: EditFsInvalidateOptions): Set<string> {
        const suppressed = new Set<string>();
        const activeOrPending = new Set<string>();
        const addWriteKeys = (writesMap: Map<string, JjEditFsPendingWrite[]>): void => {
            for (const [repoKey, writes] of writesMap) {
                for (const w of writes) {
                    suppressed.add(w.uri.toString());
                    const repo = this._repositoryManager.getRepositoryForUri(w.uri);
                    const platform = repo?.jj.system.platform;
                    const normalizedRepo = toFsComparisonKey(repoKey, platform);
                    const normalizedPath = toFsComparisonKey(w.filePath, platform);
                    activeOrPending.add(`${normalizedRepo}\0${w.revision}\0${normalizedPath}`);
                }
            }
        };
        addWriteKeys(this._pendingWrites);
        addWriteKeys(this._activeWrites);

        const candidateKeys = new Set<string>([
            ...this._uriTracker.getTrackedUriStrings(),
            ...this._uriStats.keys(),
            ...this._selfWrittenCommitIds.keys(),
        ]);

        for (const uriKey of candidateKeys) {
            let uri: Uri;
            try {
                uri = Uri.parse(uriKey);
            } catch {
                continue;
            }
            const repo = this._repositoryManager.getRepositoryForUri(uri);
            if (!repo) {
                continue;
            }
            if (options?.repoRoot && !this._matchesRepoRoot(repo, options.repoRoot)) {
                continue;
            }

            let parsed: { revision: string; filePath: string };
            try {
                parsed = parseEditUri(uri, repo.jj.system.platform);
            } catch {
                continue;
            }

            const platform = repo.jj.system.platform;
            const normalizedRepo = toFsComparisonKey(repo.rootUri.fsPath, platform);
            const normalizedPath = toFsComparisonKey(parsed.filePath, platform);
            if (activeOrPending.has(`${normalizedRepo}\0${parsed.revision}\0${normalizedPath}`)) {
                suppressed.add(uriKey);
                continue;
            }

            if (options?.repoRoot && options.revisionCommitIds) {
                const writtenCommitId = this._selfWrittenCommitIds.peek(uriKey);
                if (writtenCommitId !== undefined) {
                    const liveCommitId = options.revisionCommitIds.get(parsed.revision);
                    if (liveCommitId !== undefined && liveCommitId === writtenCommitId) {
                        suppressed.add(uriKey);
                    } else {
                        this._selfWrittenCommitIds.delete(uriKey);
                    }
                }
            } else if (!options?.revisionCommitIds) {
                this._selfWrittenCommitIds.delete(uriKey);
            }
        }

        return suppressed;
    }

    invalidateCache(options?: EditFsInvalidateOptions): Uri[] {
        if (this._isDisposed) {
            return [];
        }
        const suppressedKeys = this._collectSuppressedKeys(options);

        let fallbackMtime: number;
        if (options?.repoRoot) {
            const samplePlatform = this._repositoryManager.getRepositoryForUri(Uri.file(options.repoRoot))?.jj.system
                .platform;
            const matchedRepoKey = toFsComparisonKey(options.repoRoot, samplePlatform);
            const nextRepoEpoch = Math.max(this._globalEpoch, this._repoEpochs.get(matchedRepoKey) ?? 0) + 1;
            this._repoEpochs.set(matchedRepoKey, nextRepoEpoch);
            fallbackMtime = BASE_MTIME + nextRepoEpoch;
        } else {
            const maxRepoEpoch = this._repoEpochs.size > 0 ? Math.max(...this._repoEpochs.values()) : 0;
            this._globalEpoch = Math.max(this._globalEpoch, maxRepoEpoch) + 1;
            this._repoEpochs.clear();
            fallbackMtime = BASE_MTIME + this._globalEpoch;
        }

        for (const [uriKey, entry] of this._uriStats.entries()) {
            if (suppressedKeys.has(uriKey)) {
                continue;
            }
            if (options?.repoRoot) {
                let repo: JjRepository | undefined;
                try {
                    repo = this._repositoryManager.getRepositoryForUri(Uri.parse(uriKey));
                } catch {
                    continue;
                }
                if (!repo || !this._matchesRepoRoot(repo, options.repoRoot)) {
                    continue;
                }
            }
            entry.mtime = Math.max(entry.mtime + 1, fallbackMtime);
            this._bumpWriteSeq(uriKey);
        }

        return this._uriTracker.fireChangeEvents([], {
            excludeUris: suppressedKeys,
            repoRoot: options?.repoRoot,
        });
    }

    private _getInMemoryByteLength(uri: Uri): number | undefined {
        const repo = this._repositoryManager.getRepositoryForUri(uri);
        if (!repo) {
            return undefined;
        }
        const platform = repo.jj.system.platform;
        let parsed: { revision: string; filePath: string };
        try {
            parsed = parseEditUri(uri, platform);
        } catch {
            return undefined;
        }
        const content = this.getPendingOrActiveContent(repo.rootUri.fsPath, parsed.revision, parsed.filePath, platform);
        return content?.byteLength;
    }

    stat(uri: Uri): FileStatLike {
        const key = uri.toString();
        const cached = this._uriStats.get(key);
        const repo = this._repositoryManager.getRepositoryForUri(uri);
        const inMemorySize = this._getInMemoryByteLength(uri);
        return {
            type: 1, // File
            ctime: 0,
            mtime: cached ? cached.mtime : this._getFallbackMtime(repo?.rootUri.fsPath, repo?.jj.system.platform),
            size: inMemorySize ?? cached?.size ?? 0,
        };
    }

    private getPendingOrActiveContent(
        repoKey: string,
        revision: string,
        filePath: string,
        platform?: HostPlatform | string,
    ): Uint8Array | undefined {
        const normalizedPath = toFsComparisonKey(filePath, platform);
        const isMatch = (w: JjEditFsPendingWrite) =>
            w.revision === revision && toFsComparisonKey(w.filePath, platform) === normalizedPath;

        const pending = this._pendingWrites.get(repoKey)?.findLast(isMatch);
        if (pending) {
            return pending.content;
        }

        const active = this._activeWrites.get(repoKey)?.findLast(isMatch);
        return active?.content;
    }

    private _recordReadStat(
        uriKey: string,
        size: number,
        expectedSeq: number,
        repoRoot: string,
        platform?: HostPlatform | string,
    ): void {
        if (this._isDisposed) {
            return;
        }
        if ((this._uriWriteSeq.peek(uriKey) ?? 0) !== expectedSeq) {
            return;
        }
        const existing = this._uriStats.peek(uriKey);
        this._uriStats.set(uriKey, {
            mtime: existing?.mtime ?? this._getFallbackMtime(repoRoot, platform),
            size,
        });
    }

    async readFile(uri: Uri): Promise<Uint8Array> {
        if (this._isDisposed) {
            throw new Error('JjEditFsService is disposed');
        }
        const repo = this._repositoryManager.getRepositoryForUri(uri);
        const platform = repo?.jj.system.platform;
        const { revision, filePath } = parseEditUri(uri, platform);
        if (!repo) {
            this._repositoryManager.outputChannel.info(
                `[JjEditFsService] No Jujutsu repository resolved for URI: ${uri.toString()} (scheme: ${uri.scheme}, fsPath: ${filePath})`,
            );
            throw new Error(`No Jujutsu repository found for: ${filePath}`);
        }
        this._uriTracker.recordAccess(uri);

        const uriKey = uri.toString();
        const repoKey = repo.rootUri.fsPath;
        const startSeq = this._uriWriteSeq.peek(uriKey) ?? 0;
        const inMemoryContent = this.getPendingOrActiveContent(repoKey, revision, filePath, platform);
        if (inMemoryContent !== undefined) {
            this._recordReadStat(uriKey, inMemoryContent.byteLength, startSeq, repoKey, platform);
            return inMemoryContent.slice();
        }

        let isWorkingCopy = revision === '@';
        if (!isWorkingCopy) {
            const wcEntry = await repo.jj.getLogEntry('@').catch(() => undefined);
            if (this._isDisposed) {
                throw new Error('JjEditFsService is disposed');
            }
            const refreshedPending = this.getPendingOrActiveContent(repoKey, revision, filePath, platform);
            if (refreshedPending !== undefined) {
                this._recordReadStat(uriKey, refreshedPending.byteLength, startSeq, repoKey, platform);
                return refreshedPending.slice();
            }
            if (wcEntry) {
                // Exact match only: avoids prefix/suffix collisions with bookmarks, revsets,
                // hidden commits, or divergent siblings sharing a base change_id.
                isWorkingCopy = revision === wcEntry.commit_id || revision === wcEntry.change_id;
            }
        }
        if (isWorkingCopy) {
            try {
                if (repo.host.system?.fs) {
                    const diskBytes = await repo.host.system.fs.readBinaryFile(filePath);
                    this._recordReadStat(uriKey, diskBytes.byteLength, startSeq, repoKey, platform);
                    return diskBytes;
                }
            } catch {
                // Fallback to jj file show if disk file is missing/unreadable
            }
        }

        const bytes = await repo.jj.getFileBinaryContent(filePath, revision);
        this._recordReadStat(uriKey, bytes.byteLength, startSeq, repoKey, platform);
        return bytes;
    }

    async writeFile(uri: Uri, content: Uint8Array): Promise<void> {
        if (this._isDisposed) {
            throw new Error('JjEditFsService is disposed');
        }
        const repo = this._repositoryManager.getRepositoryForUri(uri);
        const platform = repo?.jj.system.platform;
        const { revision, filePath } = parseEditUri(uri, platform);
        if (!repo) {
            this._repositoryManager.outputChannel.info(
                `[JjEditFsService] No Jujutsu repository resolved for write: ${uri.toString()} (scheme: ${uri.scheme}, fsPath: ${filePath})`,
            );
            throw new Error(`No Jujutsu repository found for: ${filePath}`);
        }

        const repoKey = repo.rootUri.fsPath;
        const cloned = content.slice();
        const uriKey = uri.toString();
        const existing = this._uriStats.peek(uriKey);
        this._bumpWriteSeq(uriKey);
        this._uriStats.set(uriKey, {
            mtime: existing?.mtime ?? this._getFallbackMtime(repoKey, platform),
            size: cloned.byteLength,
        });

        return new Promise<void>((resolve, reject) => {
            const pendingList = this._pendingWrites.get(repoKey) || [];
            pendingList.push({
                revision,
                filePath,
                content: cloned,
                uri,
                prevSize: existing?.size,
                resolve,
                reject,
            });
            this._pendingWrites.set(repoKey, pendingList);

            if (this._writeTimer) {
                clearTimeout(this._writeTimer);
            }
            this._writeTimer = setTimeout(() => {
                this._writeTimer = undefined;
                this._flushPendingWrites();
            }, WRITE_FLUSH_DEBOUNCE_MS);
        });
    }

    private _hasNewerQueuedWrite(
        repoKey: string,
        write: JjEditFsPendingWrite,
        platform?: HostPlatform | string,
    ): boolean {
        const normalizedPath = toFsComparisonKey(write.filePath, platform);
        const pending = this._pendingWrites.get(repoKey);
        if (!pending) {
            return false;
        }
        return pending.some(
            (w) => w.revision === write.revision && toFsComparisonKey(w.filePath, platform) === normalizedPath,
        );
    }

    private async _flushRevisionWrites(
        repo: JjRepository,
        revision: string,
        revWrites: JjEditFsPendingWrite[],
    ): Promise<void> {
        const platform = repo.jj.system.platform;
        const repoKey = repo.rootUri.fsPath;
        try {
            // Coalesce writes targeting the same canonical file path so jj diffedit receives
            // each file once and every URI for that file records the winning byte length.
            const winningByPath = new Map<string, { filePath: string; content: Uint8Array }>();
            for (const w of revWrites) {
                const pathKey = toFsComparisonKey(w.filePath, platform);
                winningByPath.set(pathKey, { filePath: w.filePath, content: w.content });
            }
            const filesMap = new Map<string, Uint8Array>();
            for (const winner of winningByPath.values()) {
                filesMap.set(winner.filePath, winner.content);
            }

            await repo.jj.setFilesBinaryContent(revision, filesMap);
            if (this._isDisposed) {
                for (const w of revWrites) {
                    w.reject(new Error('JjEditFsService disposed'));
                }
                return;
            }

            const postEntries = await repo.jj.getLog({ revision, limit: 2, omitChanges: true }).catch(() => []);
            if (this._isDisposed) {
                for (const w of revWrites) {
                    w.reject(new Error('JjEditFsService disposed'));
                }
                return;
            }
            const postWriteCommitId = postEntries.length === 1 ? postEntries[0]?.commit_id : undefined;
            const fallbackMtime = this._getFallbackMtime(repoKey, platform);

            for (const w of revWrites) {
                const key = w.uri.toString();
                const pathKey = toFsComparisonKey(w.filePath, platform);
                const winningSize = winningByPath.get(pathKey)?.content.byteLength ?? w.content.byteLength;
                const prevMtime = this._uriStats.peek(key)?.mtime ?? fallbackMtime;
                const nextMtime = Math.max(prevMtime, fallbackMtime) + 1;
                this._uriStats.set(key, { mtime: nextMtime, size: winningSize });
                this._bumpWriteSeq(key);
                if (postWriteCommitId) {
                    this._selfWrittenCommitIds.set(key, postWriteCommitId);
                } else {
                    this._selfWrittenCommitIds.delete(key);
                }
            }

            // Resolve callers before firing change notifications or onDidWrite callbacks
            // so waiters settle deterministically before any re-entrant invalidation.
            for (const w of revWrites) {
                w.resolve();
            }

            this._uriTracker.fireDirectChangeEvents(revWrites.map((w) => w.uri));

            if (!this._isDisposed && this.onDidWrite) {
                try {
                    this.onDidWrite(repo);
                } catch (err: unknown) {
                    this._repositoryManager.outputChannel.error(
                        `[JjEditFsService] onDidWrite callback failed: ${String(err)}`,
                    );
                }
            }
        } catch (err: unknown) {
            if (!this._isDisposed) {
                for (const w of revWrites) {
                    if (this._hasNewerQueuedWrite(repoKey, w, platform)) {
                        continue;
                    }
                    const key = w.uri.toString();
                    const existing = this._uriStats.peek(key);
                    if (w.prevSize !== undefined && existing) {
                        this._uriStats.set(key, { mtime: existing.mtime, size: w.prevSize });
                    } else if (w.prevSize === undefined) {
                        this._uriStats.delete(key);
                    }
                    this._bumpWriteSeq(key);
                }
            }
            for (const w of revWrites) {
                w.reject(err);
            }
        }
    }

    private _groupWritesByRevision(writes: JjEditFsPendingWrite[]): Map<string, JjEditFsPendingWrite[]> {
        const writesByRevision = new Map<string, JjEditFsPendingWrite[]>();
        for (const write of writes) {
            const list = writesByRevision.get(write.revision) || [];
            list.push(write);
            writesByRevision.set(write.revision, list);
        }
        return writesByRevision;
    }

    private async _flushRepoWrites(repoKey: string, writes: JjEditFsPendingWrite[]): Promise<void> {
        if (this._isDisposed) {
            for (const write of writes) {
                write.reject(new Error('JjEditFsService disposed'));
            }
            this._activeWrites.delete(repoKey);
            return;
        }

        try {
            const repo = this._repositoryManager.getRepositoryForUri(Uri.file(repoKey));
            if (!repo) {
                for (const write of writes) {
                    write.reject(new Error(`Repository no longer available: ${repoKey}`));
                }
                return;
            }

            const writesByRevision = this._groupWritesByRevision(writes);
            for (const [revision, revWrites] of writesByRevision) {
                await this._flushSingleRevision(repo, repoKey, revision, revWrites);
            }
        } catch (repoErr: unknown) {
            for (const write of writes) {
                write.reject(repoErr);
            }
        } finally {
            this._activeWrites.delete(repoKey);
        }
    }

    private async _flushSingleRevision(
        repo: JjRepository,
        repoKey: string,
        revision: string,
        revWrites: JjEditFsPendingWrite[],
    ): Promise<void> {
        if (this._isDisposed) {
            for (const w of revWrites) {
                w.reject(new Error('JjEditFsService disposed'));
            }
            return;
        }

        try {
            await this._flushRevisionWrites(repo, revision, revWrites);
        } finally {
            this._pruneActiveWrites(repoKey, revWrites);
        }
    }

    private _pruneActiveWrites(repoKey: string, completedWrites: JjEditFsPendingWrite[]): void {
        const activeList = this._activeWrites.get(repoKey);
        if (!activeList) {
            return;
        }
        const remaining = activeList.filter((w) => !completedWrites.includes(w));
        if (remaining.length > 0) {
            this._activeWrites.set(repoKey, remaining);
            return;
        }
        this._activeWrites.delete(repoKey);
    }

    private _schedulePendingWriteFlush(): void {
        if (this._isDisposed || this._pendingWrites.size === 0 || this._writeTimer) {
            return;
        }
        this._writeTimer = setTimeout(() => {
            this._writeTimer = undefined;
            this._flushPendingWrites();
        }, WRITE_FLUSH_DEBOUNCE_MS);
    }

    private async _flushPendingWrites(): Promise<void> {
        if (this._isFlushing || this._isDisposed) {
            return;
        }
        this._isFlushing = true;
        if (this._writeTimer) {
            clearTimeout(this._writeTimer);
            this._writeTimer = undefined;
        }

        try {
            if (this._pendingWrites.size === 0 || this._isDisposed) {
                return;
            }
            const writesByRepo = new Map(this._pendingWrites);
            this._pendingWrites.clear();
            this._activeWrites = writesByRepo;

            for (const [repoKey, writes] of writesByRepo) {
                if (this._isDisposed) {
                    break;
                }
                await this._flushRepoWrites(repoKey, writes);
            }
        } finally {
            this._activeWrites.clear();
            this._isFlushing = false;
            this._schedulePendingWriteFlush();
        }
    }
}
