/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { toError } from '../utils/error-utils';
import { canAbsorbCommit, canSquashCommit, formatDisplayChangeId, isMutableCommit } from '../utils/jj-utils';
import type { LoggerChannel } from '../utils/output-channel';
import { type AsyncEvent, AsyncEventEmitter, type Disposable, type Event, EventEmitter } from './host/events';
import { ScmContextValue } from './jj-context-keys';
import type { JjRepository } from './jj-repository';
import type { JjService } from './jj-service';
import type { CommitParent, JjLogEntry, JjStatusEntry } from './jj-types';
import { t } from './l10n';
import { createRepoFileUri, encodeJjViewQuery, getRepoRelativePath, getRevisionFromUri, type Uri } from './uri-utils';

export interface ScmAncestorEntry {
    entry: JjLogEntry;
    prefix: string;
    isMutable: boolean;
    canSquash: boolean;
    canSquashIntoAncestor?: boolean;
    changes: JjStatusEntry[];
    label: string;
    contextValue: string;
}

export interface ScmSnapshot {
    currentEntry: JjLogEntry | undefined;
    workingCopyChanges: JjStatusEntry[];
    workingCopyStatuses: Map<string, JjStatusEntry>;
    workingCopyLabel: string;
    workingCopyContextValue: string;
    conflictedPaths: string[];
    ancestors: ScmAncestorEntry[];
    parentMutable: boolean;
    canSquashIntoAncestor?: boolean;
    hasChild: boolean;
    description: string;
    workingCopyCount: number;
    reason?: string;
}

export class ScmModel implements Disposable {
    private static readonly MAX_MUTABLE_ANCESTORS_CAP = 1000;
    private _disposed = false;
    private disposables: Disposable[] = [];
    private _repoStatusDisposable: Disposable | undefined;
    private _repo: JjRepository;
    private _snapshot: ScmSnapshot | undefined;
    private _selectedCommitIds: string[] = [];
    private _workingCopyStatuses = new Map<string, JjStatusEntry>();
    private _parentMutable = false;
    private _hasChild = false;
    private _currentEntry: JjLogEntry | undefined;

    private readonly _onDidChangeSnapshot = new AsyncEventEmitter<ScmSnapshot>();
    public readonly onDidChangeSnapshot: AsyncEvent<ScmSnapshot> = this._onDidChangeSnapshot.event;

    private readonly _onDidChangeStatus = new AsyncEventEmitter<void>();
    public readonly onDidChangeStatus: AsyncEvent<void> = this._onDidChangeStatus.event;

    private readonly _onDidChangeRepository = new EventEmitter<JjRepository>();
    public readonly onDidChangeRepository: Event<JjRepository> = this._onDidChangeRepository.event;

    constructor(
        repo: JjRepository,
        public readonly outputChannel: LoggerChannel,
    ) {
        this._repo = repo;
        this._repoStatusDisposable = this._repo.onDidStatusChange(async (event) => {
            await this.updateSnapshot(event);
        });
    }

    get repo(): JjRepository {
        return this._repo;
    }

    public setRepository(repo: JjRepository): void {
        if (this._disposed || this._repo.rootUri.fsPath === repo.rootUri.fsPath) {
            return;
        }
        this._repoStatusDisposable?.dispose();
        this._repo = repo;
        this._selectedCommitIds = [];
        this._repoStatusDisposable = this._repo.onDidStatusChange(async (event) => {
            await this.updateSnapshot(event);
        });
        this._onDidChangeRepository.fire(repo);
        void this.refresh({ forceSnapshot: true, reason: 'repository-changed' });
    }

    get jj(): JjService {
        return this._repo.jj;
    }

    get snapshot(): ScmSnapshot | undefined {
        return this._snapshot;
    }

    get parentMutable(): boolean {
        return this._parentMutable;
    }

    get hasChild(): boolean {
        return this._hasChild;
    }

    get currentEntry(): JjLogEntry | undefined {
        return this._currentEntry;
    }

    public getWorkingCopyStatuses(): Map<string, JjStatusEntry> {
        return this._workingCopyStatuses;
    }

    public handleSelectionChange(commitIds: string[]): void {
        this._selectedCommitIds = commitIds;
    }

    public getSelectedCommitIds(): string[] {
        return this._selectedCommitIds;
    }

    public async refresh(options: { forceSnapshot?: boolean; reason?: string } = {}): Promise<void> {
        await this.repo.refresh(options);
    }

    public async abandon(revisions: string[]): Promise<void> {
        if (revisions.length === 0) {
            return;
        }
        await this.jj.abandon(revisions);
        await this.repo.refresh();
    }

    public async restore(paths: string[]): Promise<void> {
        await this.jj.restore(paths);
        await this.repo.refresh();
    }

    public async setDescription(message: string): Promise<void> {
        await this.jj.describe(message);
        await this.repo.refresh({ reason: 'after describe' });
    }

    public getOriginalResourceUri(uri: Uri): Uri | undefined {
        const relativePath = getRepoRelativePath(uri, this.jj.workspaceRoot, this.jj.system.platform);
        const statusEntry = this._workingCopyStatuses.get(relativePath);
        if (!statusEntry || statusEntry.status === 'added') {
            return undefined;
        }

        const revision = getRevisionFromUri(uri) || '@';
        const leftPath = statusEntry.oldPath || statusEntry.path;

        return createRepoFileUri(this.jj.workspaceRoot, leftPath, 'jj-view', {
            fragment: encodeJjViewQuery({ mode: 'diff', root: this.jj.workspaceRoot, base: revision, side: 'left' }),
            platform: this.jj.system.platform,
        });
    }

    public async updateSnapshot(event: { reason: string }): Promise<void> {
        if (this._disposed) {
            return;
        }
        const reasonStr = event.reason ? ` (reason: ${event.reason})` : '';
        this.outputChannel.info(`Updating SCM Model${reasonStr}...`);
        const start = performance.now();

        const targetRepo = this._repo;
        const targetRepoPath = targetRepo.rootUri.fsPath;
        const jj = targetRepo.jj;

        try {
            const configuredMax = targetRepo.host.config.get<number>('maxMutableAncestors', 10) ?? 10;
            const maxMutableAncestors = Number.isFinite(configuredMax)
                ? Math.min(ScmModel.MAX_MUTABLE_ANCESTORS_CAP, Math.max(0, Math.floor(configuredMax)))
                : 10;
            const minChangeIdLength = targetRepo.host.config.get<number>('minChangeIdLength', 1) ?? 1;
            const limit = maxMutableAncestors === 0 ? 1 : Math.max(maxMutableAncestors * 4 + 1, 50);

            let bulkLog: JjLogEntry[];
            let currentEntry: JjLogEntry | undefined;
            let hasChild: boolean;

            if (maxMutableAncestors === 0) {
                const [workingCopyEntries, childExists] = await Promise.all([
                    jj.getLog({ revision: '@', limit: 1 }),
                    jj.hasChildren('@'),
                ]);
                bulkLog = [];
                currentEntry = workingCopyEntries[0];
                hasChild = childExists;
            } else {
                const [fetchedBulkLog, childExists] = await Promise.all([
                    jj.getLog({
                        revision: `@ | (ancestors(@, ${maxMutableAncestors + 1}) & mutable())`,
                        limit,
                    }),
                    jj.hasChildren('@'),
                ]);
                bulkLog = fetchedBulkLog;
                hasChild = childExists;
                currentEntry = bulkLog.find((e) => e.is_current_working_copy);
            }

            if (this._disposed || this._repo.rootUri.fsPath !== targetRepoPath) {
                return;
            }

            if (maxMutableAncestors > 0 && !currentEntry) {
                const workingCopyEntries = await jj.getLog({ revision: '@', limit: 1 });
                if (this._disposed || this._repo.rootUri.fsPath !== targetRepoPath) {
                    return;
                }
                currentEntry = workingCopyEntries[0] ?? bulkLog[0];
            }

            this._currentEntry = currentEntry;
            const bulkLogMap = new Map<string, JjLogEntry>(bulkLog.map((entry) => [entry.commit_id, entry]));
            if (currentEntry) {
                bulkLogMap.set(currentEntry.commit_id, currentEntry);
            }

            this._parentMutable = this.isParentMutable(currentEntry);
            this._hasChild = hasChild;

            const conflictedPathsPromise = currentEntry?.conflict
                ? jj.getConflictedFiles()
                : Promise.resolve<string[]>([]);
            // Prevent unhandled rejection if ancestor fetches throw before we await conflictedPathsPromise.
            conflictedPathsPromise.catch(() => {});

            const rawAncestors = await this.computeMutableAncestors(jj, currentEntry, bulkLogMap, maxMutableAncestors);
            if (maxMutableAncestors > 0) {
                const boundaryMissingIds = this.collectMissingCapabilityParentIds(
                    [currentEntry, ...rawAncestors.map((a) => a.entry)],
                    bulkLogMap,
                );
                await this.fetchMissingEntries(jj, boundaryMissingIds, bulkLogMap, true);
            }

            const conflictedPaths = await conflictedPathsPromise;

            if (this._disposed || this._repo.rootUri.fsPath !== targetRepoPath) {
                return;
            }

            const ancestors = rawAncestors.map((a) =>
                this.createAncestorEntry(a.entry, a.prefix, bulkLogMap, minChangeIdLength),
            );
            const workingCopyChanges = currentEntry?.changes || [];
            this._workingCopyStatuses = this.buildWorkingCopyStatusMap(workingCopyChanges, conflictedPaths);

            const canSquashIntoAncestor =
                maxMutableAncestors === 0 ? false : this.canCommitSquashIntoAncestor(currentEntry, bulkLogMap);

            this._snapshot = {
                currentEntry,
                workingCopyChanges,
                workingCopyStatuses: new Map(this._workingCopyStatuses),
                workingCopyLabel: this.computeWorkingCopyLabel(currentEntry, minChangeIdLength),
                workingCopyContextValue: this.computeWorkingCopyContextValue(currentEntry),
                conflictedPaths,
                ancestors,
                parentMutable: this._parentMutable,
                canSquashIntoAncestor,
                hasChild: this._hasChild,
                description: currentEntry?.description ? currentEntry.description.trim() : '',
                workingCopyCount: workingCopyChanges.length,
                reason: event.reason,
            };

            await this._onDidChangeSnapshot.fire(this._snapshot);
        } catch (e: unknown) {
            this.outputChannel.error(`[${this.repo.rootUri.fsPath}] Error calculating SCM snapshot`, toError(e));
        } finally {
            if (!this._disposed) {
                const duration = performance.now() - start;
                const changeCount = this._snapshot?.workingCopyCount ?? 0;
                const ancestorCount = this._snapshot?.ancestors.length ?? 0;
                this.outputChannel.info(
                    `[timing] [SCM] refresh took ${duration.toFixed(0)}ms (${changeCount} changes, ${ancestorCount} ancestors)`,
                );
                await this._onDidChangeStatus.fire();
            }
        }
    }

    private isParentMutable(currentEntry: JjLogEntry | undefined): boolean {
        return currentEntry !== undefined && canSquashCommit(currentEntry);
    }

    private countReachableMutableAncestorsUpToTwo(commit: JjLogEntry, bulkLogMap: Map<string, JjLogEntry>): number {
        const visited = new Set<string>([commit.commit_id]);
        const queue: JjLogEntry[] = [commit];
        let head = 0;
        let count = 0;

        while (head < queue.length && count < 2) {
            const current = queue[head++];
            for (const parentRef of current.parents ?? []) {
                if (parentRef.is_immutable || visited.has(parentRef.commit_id)) {
                    continue;
                }
                visited.add(parentRef.commit_id);
                count++;
                if (count >= 2) {
                    return count;
                }
                const parentEntry = bulkLogMap.get(parentRef.commit_id);
                if (parentEntry && !parentEntry.is_immutable) {
                    queue.push(parentEntry);
                }
            }
        }

        return count;
    }

    private canCommitSquashIntoAncestor(commit: JjLogEntry | undefined, bulkLogMap: Map<string, JjLogEntry>): boolean {
        if (!commit || commit.is_immutable || !commit.parents || commit.parents.length === 0) {
            return false;
        }
        const reachableMutableAncestors = this.countReachableMutableAncestorsUpToTwo(commit, bulkLogMap);
        return canSquashCommit(commit) ? reachableMutableAncestors >= 2 : reachableMutableAncestors >= 1;
    }

    private async fetchMissingEntries(
        jj: JjService,
        commitIds: readonly string[],
        bulkLogMap: Map<string, JjLogEntry>,
        omitChanges: boolean,
    ): Promise<void> {
        const uniqueMissing: string[] = [];
        const seen = new Set<string>();
        for (const id of commitIds) {
            if (!id || seen.has(id) || bulkLogMap.has(id)) {
                continue;
            }
            seen.add(id);
            uniqueMissing.push(id);
        }
        if (uniqueMissing.length === 0) {
            return;
        }
        const fetched = await jj.getLog({
            revision: uniqueMissing.join(' | '),
            limit: uniqueMissing.length,
            omitChanges,
        });
        for (const entry of fetched) {
            bulkLogMap.set(entry.commit_id, entry);
        }
    }

    private collectMissingCapabilityParentIds(
        commits: readonly (JjLogEntry | undefined)[],
        bulkLogMap: Map<string, JjLogEntry>,
    ): string[] {
        const missingIds: string[] = [];
        for (const commit of commits) {
            if (!commit || !canSquashCommit(commit)) {
                continue;
            }
            const parentRef = commit.parents?.[0];
            if (!parentRef || parentRef.is_immutable || bulkLogMap.has(parentRef.commit_id)) {
                continue;
            }
            missingIds.push(parentRef.commit_id);
        }
        return missingIds;
    }

    private async computeMutableAncestors(
        jj: JjService,
        currentEntry: JjLogEntry | undefined,
        bulkLogMap: Map<string, JjLogEntry>,
        maxMutableAncestors: number,
    ): Promise<Array<{ entry: JjLogEntry; prefix: string }>> {
        if (!currentEntry || maxMutableAncestors <= 0) {
            return [];
        }

        const ancestorsToDisplay: Array<{ entry: JjLogEntry; prefix: string }> = [];
        const visited = new Set<string>([currentEntry.commit_id]);
        const queue: Array<{ entry: JjLogEntry; depth: number }> = [{ entry: currentEntry, depth: 0 }];
        let head = 0;

        while (head < queue.length && ancestorsToDisplay.length < maxMutableAncestors) {
            const { entry: currentFocus, depth } = queue[head++];
            const parents: CommitParent[] | undefined = currentFocus.parents;
            if (!parents || parents.length === 0) {
                continue;
            }

            const remainingSlots = maxMutableAncestors - ancestorsToDisplay.length;
            const missingParentIds: string[] = [];
            for (const parentRef of parents) {
                if (parentRef.is_immutable || visited.has(parentRef.commit_id) || bulkLogMap.has(parentRef.commit_id)) {
                    continue;
                }
                missingParentIds.push(parentRef.commit_id);
                if (missingParentIds.length >= remainingSlots) {
                    break;
                }
            }
            if (missingParentIds.length > 0) {
                await this.fetchMissingEntries(jj, missingParentIds, bulkLogMap, false);
            }

            const isMerge = parents.length > 1;
            const nextDepth = depth + 1;

            for (let i = 0; i < parents.length && ancestorsToDisplay.length < maxMutableAncestors; i++) {
                const parentRef = parents[i];
                if (parentRef.is_immutable || visited.has(parentRef.commit_id)) {
                    continue;
                }
                const parentEntry = bulkLogMap.get(parentRef.commit_id);
                if (!parentEntry || parentEntry.is_immutable) {
                    continue;
                }

                visited.add(parentEntry.commit_id);
                const prefix = isMerge ? `@-${nextDepth}^${i + 1}` : `@-${nextDepth}`;
                ancestorsToDisplay.push({ entry: parentEntry, prefix });
                queue.push({ entry: parentEntry, depth: nextDepth });
            }
        }

        return ancestorsToDisplay;
    }

    private createAncestorEntry(
        parentEntry: JjLogEntry,
        prefix: string,
        bulkLogMap: Map<string, JjLogEntry>,
        minChangeIdLength: number,
    ): ScmAncestorEntry {
        const canSquash = canSquashCommit(parentEntry);
        const canSquashIntoAncestor = this.canCommitSquashIntoAncestor(parentEntry, bulkLogMap);

        const shortId = formatDisplayChangeId(parentEntry.change_id, parentEntry.change_id_shortest, minChangeIdLength);
        const subject = this.extractDescriptionSubject(parentEntry.description) || t('(no description)');
        const label = `${prefix}: ${shortId} - ${subject}`;

        const groupFlags: string[] = [
            ScmContextValue.GroupAllowShowMultiFileDiff,
            ScmContextValue.GroupAllowShowDetails,
        ];
        if (isMutableCommit(parentEntry)) {
            groupFlags.push(ScmContextValue.GroupAllowEdit);
        }
        if (canSquash) {
            groupFlags.push(ScmContextValue.GroupAllowSquash);
        }

        return {
            entry: parentEntry,
            prefix,
            isMutable: !parentEntry.is_immutable,
            canSquash,
            canSquashIntoAncestor,
            changes: parentEntry.changes || [],
            label,
            contextValue: groupFlags.join(' '),
        };
    }

    private buildWorkingCopyStatusMap(changes: JjStatusEntry[], conflictedPaths: string[]): Map<string, JjStatusEntry> {
        const statusMap = new Map<string, JjStatusEntry>();

        for (const c of changes) {
            const withSlash = c.path.startsWith('/') ? c.path : `/${c.path}`;
            const withoutSlash = c.path.startsWith('/') ? c.path.slice(1) : c.path;
            statusMap.set(withSlash, c);
            statusMap.set(withoutSlash, c);
        }

        for (const cPath of conflictedPaths) {
            const entry: JjStatusEntry = { path: cPath, status: 'modified', conflicted: true };
            const withSlash = cPath.startsWith('/') ? cPath : `/${cPath}`;
            const withoutSlash = cPath.startsWith('/') ? cPath.slice(1) : cPath;
            statusMap.set(withSlash, entry);
            statusMap.set(withoutSlash, entry);
        }

        return statusMap;
    }

    private extractDescriptionSubject(description: string | undefined): string {
        const trimmed = description?.trim();
        if (!trimmed) {
            return '';
        }
        return trimmed.split('\n', 1)[0].trim();
    }

    private computeWorkingCopyLabel(currentEntry: JjLogEntry | undefined, minChangeIdLength: number): string {
        if (!currentEntry) {
            return t('Working Copy');
        }
        const shortId = formatDisplayChangeId(
            currentEntry.change_id,
            currentEntry.change_id_shortest,
            minChangeIdLength,
        );
        const subject = this.extractDescriptionSubject(currentEntry.description);
        return subject ? t('Working Copy: {0} - {1}', shortId, subject) : t('Working Copy: {0}', shortId);
    }

    private computeWorkingCopyContextValue(currentEntry: JjLogEntry | undefined): string {
        const wcFlags: string[] = [
            ScmContextValue.WorkingCopyGroup,
            ScmContextValue.GroupAllowShowMultiFileDiff,
            ScmContextValue.GroupAllowAbandon,
        ];
        if (currentEntry) {
            if (canAbsorbCommit(currentEntry)) {
                wcFlags.push(ScmContextValue.GroupAllowAbsorb);
            }
            if (canSquashCommit(currentEntry)) {
                wcFlags.push(ScmContextValue.GroupAllowSquash);
            }
        }
        return wcFlags.join(' ');
    }

    public dispose(): void {
        this._disposed = true;
        this._repoStatusDisposable?.dispose();
        this._repoStatusDisposable = undefined;
        for (const d of this.disposables) {
            d.dispose();
        }
        this.disposables = [];
        this._onDidChangeSnapshot.dispose();
        this._onDidChangeStatus.dispose();
        this._onDidChangeRepository.dispose();
    }
}
