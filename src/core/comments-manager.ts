/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type DiffHunkRange, mapLineAcrossHunks } from '../utils/line-drift';
import type { CodeForgeCommentThread, CodeForgeProvider } from './code-forge-provider';
import type { CommentThread } from './comments-types';
import { type Disposable, type Event, EventEmitter } from './host/events';
import type { HostEnvironment } from './host/host-environment';
import { showJjError } from './host/ui-helpers';
import type { JjRepository } from './jj-repository';
import type { JjRepositoryManager } from './jj-repository-manager';
import type { CodeForgeChangeInfo, JjBookmark, JjLogEntry } from './jj-types';
import { t } from './l10n';
import { normalizeRepoSeparators, pathIsAbsolute, pathJoin, pathRelative } from './path-utils';

export * from './comments-types';

/** A forge change paired with the jj revision it was resolved from. */
interface ResolvedChange {
    changeInfo: CodeForgeChangeInfo;
    jjChangeId: string;
    localCommitId?: string;
}

export class CommentsManager implements Disposable {
    private _threads = new Map<string, CodeForgeCommentThread>();
    private _threadsList: CodeForgeCommentThread[] = [];
    private activeChangeId: string | undefined;
    private activeChangeInfo: CodeForgeChangeInfo | undefined;
    private activeJjChangeId: string | undefined;
    private activeLocalCommitId: string | undefined;
    private activeRepoPath: string | undefined;
    private disposables: Disposable[] = [];
    private repoDisposables: Disposable[] = [];
    private explicitChangeId: string | undefined;
    private lastWorkingCopyId: string | undefined;
    private activeLoadController?: AbortController;
    private explicitLoadCount = 0;

    private readonly _onDidChangeThreads = new EventEmitter<CodeForgeCommentThread[]>();
    public readonly onDidChangeThreads: Event<CodeForgeCommentThread[]> = this._onDidChangeThreads.event;

    constructor(
        private readonly repositoryManager: JjRepositoryManager,
        private readonly host: HostEnvironment,
    ) {
        // Clear comments when active repository changes
        this.disposables.push(
            this.repositoryManager.onDidChangeFocusedRepository(() => {
                this.clearActiveChange();
                this.clearThreads();
                this.explicitChangeId = undefined;
                this.lastWorkingCopyId = undefined;
                this.updateRepoSubscriptions();
            }),
        );

        if (this.host.config.onDidChangeConfiguration) {
            this.disposables.push(
                this.host.config.onDidChangeConfiguration((e) => {
                    if (e.affectsConfiguration('jj-view.codeForge.enableComments')) {
                        if (this.isCommentsEnabled()) {
                            this.pullCommentsAutomatically().catch(() => {});
                        } else {
                            if (this.activeLoadController) {
                                this.activeLoadController.abort();
                            }
                            this.clearActiveChange();
                            this.clearThreads();
                        }
                    }
                }),
            );
        }

        this.updateRepoSubscriptions();
    }

    private isCommentsEnabled(): boolean {
        return this.host.config.get<boolean>('codeForge.enableComments', true) ?? true;
    }

    public get threads(): readonly CodeForgeCommentThread[] {
        return this._threadsList;
    }

    public getThreads(): readonly CodeForgeCommentThread[] {
        return this._threadsList;
    }

    public get activeChange(): CodeForgeChangeInfo | undefined {
        return this.activeChangeInfo;
    }

    /** The forge's identifier for the change whose threads are loaded. */
    public get currentChangeId(): string | undefined {
        return this.activeChangeId;
    }

    /** The jj change id of the revision whose threads are loaded. */
    public get currentJjChangeId(): string | undefined {
        return this.activeJjChangeId;
    }

    public get currentRepoPath(): string | undefined {
        return this.activeRepoPath;
    }

    private clearActiveChange(): void {
        this.activeChangeId = undefined;
        this.activeChangeInfo = undefined;
        this.activeJjChangeId = undefined;
        this.activeLocalCommitId = undefined;
        this.activeRepoPath = undefined;
    }

    private updateRepoSubscriptions(): void {
        for (const d of this.repoDisposables) {
            d.dispose();
        }
        this.repoDisposables = [];

        const repo = this.repositoryManager.focusedRepository;
        if (!repo) {
            return;
        }

        // Trigger automatic pull immediately
        this.pullCommentsAutomatically().catch(() => {});

        // Listen for status changes (e.g. checkouts, commits)
        this.repoDisposables.push(
            repo.onDidStatusChange(() => {
                this.pullCommentsAutomatically().catch(() => {});
            }),
        );

        // Listen for remote updates from CodeForgeService
        this.repoDisposables.push(
            repo.codeForge.onDidUpdate(() => {
                this.pullCommentsAutomatically().catch(() => {});
            }),
        );
    }

    /**
     * Resolves the forge change info for a given revision.
     * Uses a cached value if available, or fetches revision details from jujutsu.
     */
    private async resolveChangeInfo(
        repo: JjRepository,
        activeProvider: CodeForgeProvider,
        revision: string,
        logEntry?: JjLogEntry,
    ): Promise<ResolvedChange | undefined> {
        try {
            if (!logEntry) {
                const logEntries = await repo.jj.getLog({ revision, omitChanges: true });
                logEntry = logEntries[0];
            }
            if (!logEntry) {
                return undefined;
            }
            if (logEntry.is_current_working_copy || revision === '@') {
                this.lastWorkingCopyId = logEntry.commit_id;
            }
            const bookmarks = (logEntry.bookmarks ?? [])
                .filter((b: JjBookmark) => !b.remote)
                .map((b: JjBookmark) => b.name);
            const changeInfo = activeProvider.getCachedChangeInfo(
                logEntry.change_id,
                logEntry.description,
                bookmarks,
                logEntry.commit_id,
            );
            if (!changeInfo) {
                return undefined;
            }
            return { changeInfo, jjChangeId: logEntry.change_id, localCommitId: logEntry.commit_id };
        } catch {
            // Ignore error
        }
        return undefined;
    }

    private startNewLoad(): AbortSignal {
        if (this.activeLoadController) {
            this.activeLoadController.abort();
        }
        this.activeLoadController = new AbortController();
        return this.activeLoadController.signal;
    }

    /**
     * Automatically detects the target revision to show comments for.
     * Checks the working copy `@` first, and falls back to the parent `@-`.
     */
    private async detectTargetChange(
        repo: JjRepository,
        activeProvider: CodeForgeProvider,
        signal: AbortSignal,
        workingCopyLogEntry?: JjLogEntry,
    ): Promise<ResolvedChange | undefined> {
        if (this.explicitChangeId) {
            const explicit = await this.resolveChangeInfo(repo, activeProvider, this.explicitChangeId);
            if (signal.aborted) {
                return undefined;
            }
            return explicit;
        }

        const workingCopy = await this.resolveChangeInfo(repo, activeProvider, '@', workingCopyLogEntry);
        if (signal.aborted) {
            return undefined;
        }
        if (workingCopy) {
            return workingCopy;
        }

        let parentLogEntry: JjLogEntry | undefined;
        try {
            const parentLogEntries = await repo.jj.getLog({ revision: '@-', omitChanges: true });
            if (signal.aborted) {
                return undefined;
            }
            parentLogEntry = parentLogEntries[0];
        } catch {
            // Ignore
        }

        const parent = await this.resolveChangeInfo(repo, activeProvider, '@-', parentLogEntry);
        if (signal.aborted) {
            return undefined;
        }
        return parent;
    }

    /**
     * Periodically or reactively pulls comments for the active target change.
     * Cancels any active load if a new pull is triggered.
     */
    public async pullCommentsAutomatically(): Promise<void> {
        if (!this.isCommentsEnabled()) {
            if (this.activeLoadController) {
                this.activeLoadController.abort();
            }
            this.clearActiveChange();
            this.clearThreads();
            return;
        }
        if (this.explicitLoadCount > 0) {
            return;
        }
        const signal = this.startNewLoad();

        try {
            const repo = this.repositoryManager.focusedRepository;
            if (!repo) {
                this.clearActiveChange();
                this.clearThreads();
                return;
            }
            if (signal.aborted) {
                return;
            }

            const { activeProvider } = repo.codeForge;
            if (!activeProvider?.getCommentThreads) {
                this.clearActiveChange();
                this.clearThreads();
                return;
            }

            // Check if the working copy @ has changed commit ID
            let currentWorkingCopyId: string | undefined;
            let workingCopyLogEntry: JjLogEntry | undefined;
            try {
                const logEntries = await repo.jj.getLog({ revision: '@', omitChanges: true });
                if (signal.aborted) {
                    return;
                }
                workingCopyLogEntry = logEntries[0];
                currentWorkingCopyId = workingCopyLogEntry?.commit_id;
            } catch {
                // Ignore
            }

            if (
                this.lastWorkingCopyId !== undefined &&
                currentWorkingCopyId &&
                currentWorkingCopyId !== this.lastWorkingCopyId
            ) {
                // Working copy changed (e.g. checkout / commit), reset explicit change targeting
                this.explicitChangeId = undefined;
            }
            if (currentWorkingCopyId) {
                this.lastWorkingCopyId = currentWorkingCopyId;
            }

            const target = await this.detectTargetChange(repo, activeProvider, signal, workingCopyLogEntry);
            if (signal.aborted) {
                return;
            }

            if (target) {
                await this.loadCommentsForChange(target, signal);
            } else {
                this.clearActiveChange();
                this.clearThreads();
            }
        } catch {
            // Ignore
        }
    }

    /**
     * Lightweight method to pull comments for the active target change directly.
     * Avoids running any slow jj CLI queries.
     */
    public async refreshActiveChangeComments(): Promise<void> {
        if (!this.isCommentsEnabled()) {
            return;
        }
        const repo = this.repositoryManager.focusedRepository;
        if (!repo || !this.activeChangeInfo || !this.activeJjChangeId) {
            return;
        }
        const signal = this.startNewLoad();
        await this.loadCommentsForChange(
            {
                changeInfo: this.activeChangeInfo,
                jjChangeId: this.activeJjChangeId,
                localCommitId: this.activeLocalCommitId,
            },
            signal,
        );
    }

    /**
     * Loads comment threads from the forge provider for a specific revision.
     */
    private async loadCommentsForChange(target: ResolvedChange, signal: AbortSignal): Promise<void> {
        if (!this.isCommentsEnabled()) {
            this.clearActiveChange();
            this.clearThreads();
            return;
        }
        const repo = this.repositoryManager.focusedRepository;
        if (!repo) {
            return;
        }

        const { activeProvider } = repo.codeForge;
        if (!activeProvider?.getCommentThreads) {
            return;
        }

        const providerChangeId = target.changeInfo.id;
        if (signal.aborted) {
            return;
        }

        // Clear existing threads immediately if switching to a different change to avoid stale state
        if (this.activeChangeId !== providerChangeId) {
            this.clearActiveChange();
            this.clearThreads();
        }

        const provider = activeProvider as Required<Pick<CodeForgeProvider, 'getCommentThreads'>> & CodeForgeProvider;

        try {
            const rawThreadsList = await provider.getCommentThreads(providerChangeId, signal);
            if (signal.aborted || !this.isCommentsEnabled()) {
                return;
            }
            const threadsList = await this.applyDriftCorrection(repo, target, rawThreadsList, signal);
            if (signal.aborted || !this.isCommentsEnabled()) {
                return;
            }
            this.activeChangeId = providerChangeId;
            this.activeChangeInfo = target.changeInfo;
            this.activeJjChangeId = target.jjChangeId;
            this.activeLocalCommitId = target.localCommitId;
            this.activeRepoPath = repo.rootUri.fsPath;
            this._threadsList = threadsList;
            this._threads = new Map(threadsList.map((t) => [t.id, t]));
            this._onDidChangeThreads.fire(threadsList);
        } catch {
            // Ignore/log
        }
    }

    /**
     * Adjusts comment thread line numbers for local edits made since the comment's anchor revision.
     */
    private async applyDriftCorrection(
        repo: JjRepository,
        target: ResolvedChange,
        threadsList: CodeForgeCommentThread[],
        signal: AbortSignal,
    ): Promise<CodeForgeCommentThread[]> {
        const localCommitId = target.localCommitId;
        if (!localCommitId || threadsList.length === 0) {
            return threadsList;
        }

        const repoRoot = repo.rootUri.fsPath;
        const remoteCurrentRev = target.changeInfo.currentRevision;
        const filesByAnchorCommit = new Map<string, Set<string>>();
        const threadTargets = new Map<
            string,
            {
                relPath: string;
                anchorCommitId?: string;
                threadCommitId?: string;
                originalLine: number;
            }
        >();

        for (const thread of threadsList) {
            if (!thread.filePath || typeof thread.line !== 'number' || thread.line <= 0) {
                continue;
            }
            if (thread.metadata?.side === 'PARENT') {
                continue;
            }
            if (thread.filePath.startsWith('/') && !thread.filePath.startsWith(repoRoot)) {
                continue;
            }

            const platform = repo.jj.system.platform;
            const fullPath = pathIsAbsolute(thread.filePath, platform)
                ? thread.filePath
                : pathJoin([repoRoot, thread.filePath], platform);
            const relPath = normalizeRepoSeparators(pathRelative(repoRoot, fullPath, platform), platform);
            const threadCommitId = thread.metadata?.commitId || undefined;
            const anchorCommitId = threadCommitId ?? remoteCurrentRev;

            if (anchorCommitId === localCommitId) {
                continue;
            }
            if (anchorCommitId && anchorCommitId === remoteCurrentRev && target.changeInfo.contentSynced === true) {
                continue;
            }
            if (!anchorCommitId && !target.changeInfo.files?.[relPath]?.newSha) {
                continue;
            }

            const originalLine = thread.metadata?.originalLine ?? thread.line;
            threadTargets.set(thread.id, {
                relPath,
                anchorCommitId,
                threadCommitId,
                originalLine,
            });

            if (anchorCommitId) {
                let fileSet = filesByAnchorCommit.get(anchorCommitId);
                if (!fileSet) {
                    fileSet = new Set<string>();
                    filesByAnchorCommit.set(anchorCommitId, fileSet);
                }
                fileSet.add(relPath);
            }
        }

        if (threadTargets.size === 0) {
            return threadsList;
        }

        const commitDiffsByAnchor = new Map<string, Map<string, DiffHunkRange[]> | undefined>();
        for (const [anchorCommitId, fileSet] of filesByAnchorCommit) {
            const diffMap = await repo.jj.getCommitDiffHunks(anchorCommitId, localCommitId, Array.from(fileSet));
            if (signal.aborted) {
                return threadsList;
            }
            commitDiffsByAnchor.set(anchorCommitId, diffMap);
        }

        const adjusted: CodeForgeCommentThread[] = [];
        for (const thread of threadsList) {
            const info = threadTargets.get(thread.id);
            if (!info) {
                adjusted.push(thread);
                continue;
            }

            const commitDiffMap = info.anchorCommitId ? commitDiffsByAnchor.get(info.anchorCommitId) : undefined;
            let hunks: DiffHunkRange[] | undefined;
            let baseLine = info.originalLine;

            if (commitDiffMap !== undefined) {
                hunks = commitDiffMap.get(info.relPath) ?? [];
            } else {
                const remoteBlobSha = target.changeInfo.files?.[info.relPath]?.newSha;
                if (!remoteBlobSha) {
                    adjusted.push(thread);
                    continue;
                }
                if (info.threadCommitId && remoteCurrentRev && info.threadCommitId !== remoteCurrentRev) {
                    if (typeof thread.metadata?.portedLine !== 'number') {
                        adjusted.push(thread);
                        continue;
                    }
                    baseLine = thread.metadata.portedLine;
                }
                hunks = await repo.jj.getBlobDiffHunks(remoteBlobSha, `${localCommitId}:${info.relPath}`);
                if (signal.aborted) {
                    return threadsList;
                }
            }

            if (!hunks) {
                adjusted.push(thread);
                continue;
            }

            const driftedLine = mapLineAcrossHunks(baseLine, hunks);
            if (driftedLine === thread.line) {
                adjusted.push(thread);
                continue;
            }

            adjusted.push({
                ...thread,
                line: driftedLine,
                metadata: {
                    ...thread.metadata,
                    originalLine: info.originalLine,
                },
            });
        }

        return adjusted;
    }

    public async showCommentsForChange(changeId: string): Promise<void> {
        if (!this.isCommentsEnabled()) {
            if (this.activeLoadController) {
                this.activeLoadController.abort();
            }
            this.clearActiveChange();
            this.clearThreads();
            return;
        }
        this.explicitChangeId = changeId;
        this.explicitLoadCount++;
        const signal = this.startNewLoad();

        try {
            const repo = this.repositoryManager.focusedRepository;
            if (!repo) {
                return;
            }
            const { activeProvider } = repo.codeForge;
            if (!activeProvider) {
                return;
            }

            const target = await this.resolveChangeInfo(repo, activeProvider, changeId);
            if (signal.aborted) {
                return;
            }

            if (target) {
                await this.loadCommentsForChange(target, signal);
            } else {
                this.clearActiveChange();
                this.clearThreads();
            }
        } finally {
            this.explicitLoadCount--;
        }
    }

    private clearThreads(): void {
        this._threadsList = [];
        this._threads.clear();
        this._onDidChangeThreads.fire([]);
    }

    public async replyToThread(reply: { thread: CommentThread; text?: string }, resolved?: boolean): Promise<void> {
        const repo = this.repositoryManager.focusedRepository;
        const changeId = this.activeChangeId;
        if (!repo || !changeId) {
            return;
        }

        const { activeProvider } = repo.codeForge;
        if (!activeProvider?.replyToCommentThread || !activeProvider.getCommentThreads) {
            return;
        }

        const threadId = reply.thread.id;
        if (!threadId) {
            return;
        }

        const targetThread = this._threads.get(threadId);
        if (!targetThread) {
            await showJjError(
                this.host.ui,
                new Error(t('Comment thread not found: {0}', threadId)),
                t('Failed to send reply'),
                repo?.jj,
                this.repositoryManager.outputChannel,
            );
            return;
        }

        const provider = activeProvider as Required<
            Pick<CodeForgeProvider, 'replyToCommentThread' | 'getCommentThreads'>
        > &
            CodeForgeProvider;

        const replyText = reply.text ?? '';
        const executeReply = async () => {
            await provider.replyToCommentThread(changeId, targetThread, replyText, resolved);
            await this.refreshActiveChangeComments();
            repo.codeForge.requestRefreshWithBackoffs();
        };

        try {
            await this.host.ui.withProgress(t('Sending reply...'), executeReply);
        } catch (err: unknown) {
            await showJjError(
                this.host.ui,
                err,
                t('Failed to send reply'),
                repo?.jj,
                this.repositoryManager.outputChannel,
            );
        }
    }

    public async toggleResolveThread(thread: CommentThread, resolved: boolean): Promise<void> {
        const repo = this.repositoryManager.focusedRepository;
        const changeId = this.activeChangeId;
        if (!repo || !changeId) {
            return;
        }

        const { activeProvider } = repo.codeForge;
        if (!activeProvider?.resolveCommentThread || !activeProvider.getCommentThreads) {
            return;
        }

        const threadId = thread.id;
        if (!threadId) {
            return;
        }

        const targetThread = this._threads.get(threadId);
        if (!targetThread) {
            await showJjError(
                this.host.ui,
                new Error(t('Comment thread not found: {0}', threadId)),
                t('Failed to toggle resolve'),
                repo?.jj,
                this.repositoryManager.outputChannel,
            );
            return;
        }

        const provider = activeProvider as Required<
            Pick<CodeForgeProvider, 'resolveCommentThread' | 'getCommentThreads'>
        > &
            CodeForgeProvider;

        const executeToggle = async () => {
            await provider.resolveCommentThread(changeId, targetThread, resolved);
            await this.refreshActiveChangeComments();
            repo.codeForge.requestRefreshWithBackoffs();
        };

        try {
            await this.host.ui.withProgress(
                resolved ? t('Resolving thread...') : t('Unresolving thread...'),
                executeToggle,
            );
        } catch (err: unknown) {
            await showJjError(
                this.host.ui,
                err,
                t('Failed to toggle resolve'),
                repo?.jj,
                this.repositoryManager.outputChannel,
            );
        }
    }

    public formatUnresolvedComments(workspaceRoot?: string): string | undefined {
        const unresolvedThreads = this._threadsList.filter((thread) => !thread.isResolved);
        if (unresolvedThreads.length === 0) {
            return undefined;
        }

        const root = workspaceRoot ?? this.activeRepoPath;
        const sorted = [...unresolvedThreads].sort((a, b) => {
            const pathA = a.filePath ?? '';
            const pathB = b.filePath ?? '';
            if (pathA !== pathB) {
                return pathA.localeCompare(pathB);
            }
            const lineA = a.line ?? 0;
            const lineB = b.line ?? 0;
            return lineA - lineB;
        });

        const info = this.activeChangeInfo;
        let result = info
            ? `### ${t('Unresolved Comments for {0}', info.displayLabel)}\n\n`
            : `### ${t('Unresolved Comments')}\n\n`;

        const platform = this.host.system?.platform;
        for (const thread of sorted) {
            let relativePath = '';
            if (thread.filePath) {
                const fullPath = pathIsAbsolute(thread.filePath, platform)
                    ? thread.filePath
                    : root
                      ? pathJoin([root, thread.filePath], platform)
                      : thread.filePath;
                relativePath = root ? pathRelative(root, fullPath, platform) : thread.filePath;
            }
            const displayPath = relativePath || thread.filePath || t('Change-level');

            if (thread.line !== undefined && thread.line > 0) {
                result += `- **${displayPath}:${thread.line}**\n`;
            } else {
                result += `- **${displayPath}**\n`;
            }

            for (const comment of thread.comments) {
                const author = comment.author?.name || t('Unknown');
                const body = comment.body ?? '';
                const indentedBody = body
                    .split(/\r?\n/)
                    .map((line) => `    > ${line}`)
                    .join('\n');
                result += `  - **${author}**:\n${indentedBody}\n`;
            }
        }

        return `${result.trim()}\n`;
    }

    public async copyUnresolvedComments(): Promise<void> {
        const repo = this.repositoryManager.focusedRepository;
        const text = this.formatUnresolvedComments(repo?.rootUri.fsPath);
        if (!text) {
            await this.host.ui.showInformation(t('No unresolved comments for the active change.'));
            return;
        }

        const unresolvedCount = this._threadsList.filter((t) => !t.isResolved).length;

        try {
            await this.host.nav.copyToClipboard(text);
            await this.host.ui.showInformation(t('Copied {0} unresolved comment(s) to clipboard.', unresolvedCount));
        } catch (error: unknown) {
            await showJjError(
                this.host.ui,
                error,
                t('Failed to copy comments to clipboard'),
                repo?.jj,
                this.repositoryManager.outputChannel,
            );
        }
    }

    public dispose(): void {
        if (this.activeLoadController) {
            this.activeLoadController.abort();
        }
        this.clearActiveChange();
        this.clearThreads();
        for (const d of this.repoDisposables) {
            d.dispose();
        }
        this.repoDisposables = [];
        for (const d of this.disposables) {
            d.dispose();
        }
        this.disposables = [];
        this._onDidChangeThreads.dispose();
    }
}
