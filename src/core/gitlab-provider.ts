/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import { chunkArray } from '../utils/array-utils';
import { AsyncCache } from '../utils/async-cache';
import { Duration } from '../utils/duration';
import { LruCache } from '../utils/lru-cache';
import type { LoggerChannel } from '../utils/output-channel';
import type { AuthCredential, AuthResult, CodeForgeAuthManager, ExtensionInstaller } from './code-forge-auth';
import type {
    AuthManageItem,
    ChangeStatusRequest,
    CodeForgeComment,
    CodeForgeCommentThread,
    CodeForgeProvider,
    GitRemote,
    StackCommitNode,
    StackSyncResult,
    UploadedFileRequest,
    UploadedRevisionDetails,
    UploadedRevisionFile,
} from './code-forge-provider';
import { getBookmarkCachedChangeInfo, resolveUploadedAndVerifyBookmarkSync } from './code-forge-sync-utils';
import { type Event, EventEmitter } from './host/events';
import type { HostEnvironment } from './host/host-environment';
import type { JjService } from './jj-service';
import type { CodeForgeChangeInfo } from './jj-types';
import { t } from './l10n';

const GITLAB_EXTENSION_ID = 'gitlab.gitlab-workflow';
const GITLAB_EXTENSION_INSTALLER: ExtensionInstaller = {
    extensionId: GITLAB_EXTENSION_ID,
    extensionName: 'GitLab Workflow',
    providerName: 'GitLab',
};

export const GitLabMergeRequestSchema = z.object({
    id: z.number(),
    iid: z.number(),
    state: z.string(),
    draft: z.boolean().nullable().optional(),
    work_in_progress: z.boolean().nullable().optional(),
    has_conflicts: z.boolean().nullable().optional(),
    merge_status: z.string().nullable().optional(),
    detailed_merge_status: z.string().nullable().optional(),
    blocking_discussions_resolved: z.boolean().nullable().optional(),
    user_notes_count: z.number().nullable().optional(),
    web_url: z.string(),
    sha: z.string().nullable().optional(),
    source_project_id: z.number().nullable().optional(),
    source_branch: z.string().nullable().optional(),
    target_branch: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    diff_refs: z
        .object({
            base_sha: z.string().nullable().optional(),
            head_sha: z.string().nullable().optional(),
            start_sha: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
});
export type GitLabMergeRequest = z.infer<typeof GitLabMergeRequestSchema>;

const GitLabMrDiffEntrySchema = z.object({
    old_path: z.string().optional(),
    new_path: z.string(),
    new_file: z.boolean().optional(),
    renamed_file: z.boolean().optional(),
    deleted_file: z.boolean().optional(),
});

const GitLabCommitResponseSchema = z.object({
    id: z.string().optional(),
    message: z.string().optional(),
    parent_ids: z.array(z.string()).optional(),
});

export const GitLabProjectInfoSchema = z.object({
    id: z.number().optional(),
    default_branch: z.string().nullable().optional(),
    forked_from_project: z
        .object({
            id: z.number().optional(),
            path_with_namespace: z.string().optional(),
        })
        .nullable()
        .optional(),
});
export type GitLabProjectInfo = z.infer<typeof GitLabProjectInfoSchema>;

interface GitLabAuthorGql {
    name: string;
    username: string;
    avatar_url?: string;
}

interface GitLabPositionGql {
    new_path?: string;
    new_line?: number;
    head_sha?: string;
}

interface GitLabNoteGql {
    id: number;
    body: string;
    created_at: string;
    author: GitLabAuthorGql;
    resolved?: boolean;
    system?: boolean;
    position?: GitLabPositionGql;
}

interface GitLabDiscussionGql {
    id: string;
    notes?: GitLabNoteGql[];
}

interface GitLabRequestContext {
    apiBaseUrl: string;
    sharedCredential?: AuthCredential;
    credentialPromise: Promise<AuthCredential | undefined> | null;
    bookmarkToCommitId: Map<string, string>;
}

export class GitLabProvider implements CodeForgeProvider {
    public readonly id = 'gitlab';
    public readonly displayName = 'GitLab';
    public readonly changeTerm = 'PR' as const;
    public readonly uploadModel = 'branch-stack' as const;
    public readonly priority = 20;
    public readonly isAuthManageable = true;

    private cache = new Map<string, CodeForgeChangeInfo>();
    private contentSyncCache = new LruCache<string, boolean>({ maxEntries: 500 });
    private uploadedDetailsCache = new AsyncCache<string, UploadedRevisionDetails | undefined>({
        ttl: Duration.minutes(5),
        maxEntries: 200,
        keepStaleOnError: true,
    });
    private uploadedFileCache = new AsyncCache<string, Uint8Array | undefined>({
        ttl: Duration.minutes(10),
        maxEntries: 200,
        keepStaleOnError: true,
    });
    private gitlabHost: string | undefined;
    private projectPath: string | undefined;
    private resolvedProjectPath: string | undefined;
    private allowedProjectIds = new Set<number>();
    private remoteProjectPaths = new Set<string>();
    private forkResolutionPromise: Promise<string> | null = null;
    private forkResolutionPromiseHasCredential = false;
    private extensionPromptShown = false;
    private projectInfoCache = new Map<string, GitLabProjectInfo>();
    private projectInfoPromiseCache = new Map<string, Promise<GitLabProjectInfo | undefined>>();

    private _onDidUpdate = new EventEmitter<void>();
    public readonly onDidUpdate: Event<void> = this._onDidUpdate.event;

    private hasWarned403 = false;

    constructor(
        private readonly authManager: CodeForgeAuthManager,
        private outputChannel: LoggerChannel,
        private host: HostEnvironment,
    ) {
        this.authManager.registerProvider(this.id, GITLAB_EXTENSION_INSTALLER);
    }

    public async detect(_workspaceRoot: string, remotes: GitRemote[]): Promise<boolean> {
        this.allowedProjectIds.clear();
        const preferredHost = this.host.config.get<string>('gitlab.host')?.trim();

        const remotePriority = (name: string): number => {
            const lower = name.toLowerCase();
            if (lower === 'upstream') {
                return 0;
            }
            if (lower === 'origin') {
                return 1;
            }
            return 2;
        };
        const prioritized = [...remotes].sort((a, b) => remotePriority(a.name) - remotePriority(b.name));

        let host: string | undefined;
        let projectPath: string | undefined;

        for (const remote of prioritized) {
            const parsed = this.parseGitLabUrl(remote.url, preferredHost);
            if (parsed) {
                host = parsed.host;
                projectPath = parsed.projectPath;
                break;
            }
        }

        if (host && projectPath) {
            const projectPaths = new Set<string>();
            for (const remote of remotes) {
                const parsed = this.parseGitLabUrl(remote.url, preferredHost);
                if (parsed) {
                    projectPaths.add(parsed.projectPath);
                }
            }
            if (this.gitlabHost !== host || this.projectPath !== projectPath) {
                this.clearCache();
                this.authManager.setProviderUnavailable(this.id, false);
                this.extensionPromptShown = false;
            }
            this.gitlabHost = host;
            this.projectPath = projectPath;
            this.remoteProjectPaths = projectPaths;
            this.outputChannel?.info(
                `[GitLabProvider] Detected GitLab repo: host=${this.gitlabHost}, projectPath=${this.projectPath}`,
            );
            return true;
        }

        this.gitlabHost = undefined;
        this.projectPath = undefined;
        return false;
    }

    private parseGitLabUrl(url: string, configuredHost?: string): { host: string; projectPath: string } | undefined {
        let cleanUrl = url.trim();
        if (cleanUrl.endsWith('.git')) {
            cleanUrl = cleanUrl.slice(0, -4);
        }

        const match = cleanUrl.match(/^(?:https?:\/\/|git@|ssh:\/\/git@)?([^:/]+)(?::\d+)?[:/](.+)$/);
        if (!match) {
            return undefined;
        }
        const urlHost = match[1].toLowerCase();
        const urlPath = match[2];

        if (configuredHost) {
            try {
                const hostUrl = new URL(configuredHost);
                const expectedHost = hostUrl.hostname.toLowerCase();
                const expectedPathname = hostUrl.pathname.replace(/\/$/, '').toLowerCase();

                if (urlHost === expectedHost) {
                    let normalizedPath = urlPath.startsWith('/') ? urlPath : `/${urlPath}`;
                    normalizedPath = normalizedPath.replace(/\/$/, '');
                    if (expectedPathname && normalizedPath.toLowerCase().startsWith(expectedPathname)) {
                        normalizedPath = normalizedPath.substring(expectedPathname.length);
                    }

                    if (normalizedPath.startsWith('/')) {
                        normalizedPath = normalizedPath.substring(1);
                    }

                    if (normalizedPath) {
                        return {
                            host: configuredHost.replace(/\/$/, ''),
                            projectPath: normalizedPath,
                        };
                    }
                }
            } catch {
                // Ignore URL parsing errors
            }

            // If configuredHost is set but did not match, only allow public gitlab.com to fall through
            if (urlHost === 'gitlab.com' || urlHost.endsWith('.gitlab.com')) {
                return {
                    host: 'https://gitlab.com',
                    projectPath: urlPath,
                };
            }
            return undefined;
        }

        // Auto-detect gitlab URLs if no configured host is specified
        if (urlHost.includes('gitlab')) {
            return {
                host: `https://${match[1]}`,
                projectPath: urlPath,
            };
        }

        return undefined;
    }

    private async promptInstallGitLabExtension(): Promise<void> {
        if (!this.host.extensions) {
            await this.promptForPat();
            return;
        }

        const installAction = t('Install Extension');
        const patAction = t('Enter Personal Access Token (PAT)');
        const choice = await this.host.ui.showWarning(
            t(
                "GitLab repository '{0}' appears to be private or requires authentication, but the GitLab authentication provider is not installed.",
                this.projectPath ?? '',
            ),
            installAction,
            patAction,
        );

        if (choice === installAction) {
            await this.host.extensions.openExtensionSearch?.(GITLAB_EXTENSION_ID);
        } else if (choice === patAction) {
            await this.promptForPat();
        }
    }

    public getCachedChangeInfo(
        _changeId?: string,
        _description?: string,
        bookmarks?: string[],
        commitId?: string,
    ): CodeForgeChangeInfo | undefined {
        return getBookmarkCachedChangeInfo(this.cache, this.contentSyncCache, bookmarks, commitId);
    }

    public async fetchStatuses(changes: ChangeStatusRequest[], jj: JjService): Promise<boolean> {
        if (!this.gitlabHost || !this.projectPath || changes.length === 0) {
            return false;
        }

        const bookmarkNames = new Set<string>();
        const bookmarkToCommitId = new Map<string, string>();
        const bookmarkToChanges = new Map<string, ChangeStatusRequest[]>();
        for (const change of changes) {
            if (change.bookmarks) {
                for (const bookmark of change.bookmarks) {
                    bookmarkNames.add(bookmark);
                    bookmarkToCommitId.set(bookmark, change.commitId);
                    const list = bookmarkToChanges.get(bookmark) ?? [];
                    list.push(change);
                    bookmarkToChanges.set(bookmark, list);
                }
            }
        }

        if (bookmarkNames.size === 0) {
            return false;
        }

        const bookmarkArray = Array.from(bookmarkNames);
        const BATCH_SIZE = 10;
        const batches = chunkArray(bookmarkArray, BATCH_SIZE);

        let changed = false;

        const processBatch = async (batch: string[]): Promise<void> => {
            try {
                const fetchedInfoMap = await this.fetchBatchFromNetwork(batch, bookmarkToCommitId);
                for (const bookmark of batch) {
                    const info = fetchedInfoMap.get(bookmark);
                    const oldInfo = this.cache.get(bookmark);

                    if (info) {
                        const syncChanged = await resolveUploadedAndVerifyBookmarkSync({
                            provider: this,
                            info,
                            matchingChanges: bookmarkToChanges.get(bookmark) ?? [],
                            jj,
                            contentSyncCache: this.contentSyncCache,
                            normalizeDescription: (desc) => desc.trim(),
                        });
                        if (syncChanged) {
                            changed = true;
                        }

                        this.cache.set(bookmark, info);
                    } else {
                        this.cache.delete(bookmark);
                    }

                    if (
                        oldInfo?.status !== info?.status ||
                        oldInfo?.currentRevision !== info?.currentRevision ||
                        oldInfo?.remoteBaseRevision !== info?.remoteBaseRevision ||
                        oldInfo?.submittable !== info?.submittable ||
                        oldInfo?.unresolvedComments !== info?.unresolvedComments ||
                        oldInfo?.remoteDescription !== info?.remoteDescription ||
                        JSON.stringify(oldInfo?.files) !== JSON.stringify(info?.files) ||
                        JSON.stringify(oldInfo?.remoteParents) !== JSON.stringify(info?.remoteParents)
                    ) {
                        changed = true;
                    }
                }
            } catch (error) {
                this.outputChannel?.error(`[GitLabProvider] Failed to fetch statuses for batch: ${error}`);
            }
        };

        await Promise.all(batches.map((batch) => processBatch(batch)));

        if (changed) {
            this._onDidUpdate.fire();
        }
        return changed;
    }

    private async fetchBatchFromNetwork(
        bookmarkNames: string[],
        bookmarkToCommitId: Map<string, string>,
    ): Promise<Map<string, CodeForgeChangeInfo>> {
        const results = new Map<string, CodeForgeChangeInfo>();
        const projectPath = this.projectPath;
        if (!this.gitlabHost || !projectPath || bookmarkNames.length === 0) {
            return results;
        }

        const sharedCredential = await this.getSessionCredential(false);
        const apiBaseUrl = process.env.JJ_VIEW_GITLAB_API_URL || `${this.gitlabHost}/api/v4`;

        // Resolve upstream project path once if fork
        if (!this.resolvedProjectPath) {
            await this.resolveForkPath(apiBaseUrl, sharedCredential);
        }

        const context: GitLabRequestContext = {
            apiBaseUrl,
            sharedCredential,
            credentialPromise: null,
            bookmarkToCommitId,
        };

        const fetchBookmarkWrapper = async (bookmark: string): Promise<void> => {
            const info = await this.fetchBookmark(bookmark, context);
            if (info) {
                results.set(bookmark, info);
            }
        };

        await Promise.all(bookmarkNames.map((bookmark) => fetchBookmarkWrapper(bookmark)));
        return results;
    }

    private async fetchBookmark(
        bookmark: string,
        context: GitLabRequestContext,
    ): Promise<CodeForgeChangeInfo | undefined> {
        const projectPath = this.projectPath;
        if (!projectPath) {
            return undefined;
        }

        const acquireCredential = async (): Promise<AuthCredential | undefined> => {
            if (context.sharedCredential) {
                return context.sharedCredential;
            }
            if (!context.credentialPromise) {
                context.credentialPromise = (async () => {
                    const promptCredential = await this.getSessionCredential(true);
                    if (promptCredential) {
                        context.sharedCredential = promptCredential;
                    }
                    return promptCredential;
                })();
            }
            return context.credentialPromise;
        };

        const getUrl = (path: string) =>
            `${context.apiBaseUrl}/projects/${encodeURIComponent(path)}/merge_requests?source_branch=${encodeURIComponent(bookmark)}&with_merge_status_recheck=true`;

        try {
            let currentPath = this.resolvedProjectPath || projectPath;
            let response = await this.gitlabFetch(getUrl(currentPath), context.sharedCredential, {});

            const retryResult = await this.tryUnauthenticatedRetry(
                response,
                currentPath,
                getUrl,
                context,
                acquireCredential,
            );
            response = retryResult.response;
            currentPath = retryResult.currentPath;

            await this.handleInvalidCredentialIfNeeded(response.status, context);

            if (!response.ok) {
                this.outputChannel?.error(
                    `[GitLabProvider] Request failed with status ${response.status}: ${response.statusText}`,
                );
                this.handle403Warning(response);
                return undefined;
            }

            const parsedJson = await response.json();
            const validation = GitLabMergeRequestSchema.array().safeParse(parsedJson);
            if (!validation.success) {
                this.outputChannel?.error(
                    `[GitLabProvider] Failed to validate MR array response: ${validation.error.message}`,
                );
                return undefined;
            }

            const mrs = validation.data;
            if (Array.isArray(mrs) && mrs.length > 0) {
                const filteredMrs = this.filterGitLabMrs(mrs, bookmark, context.bookmarkToCommitId);
                if (filteredMrs.length > 0) {
                    const openMr = filteredMrs.find((mr) => mr.state === 'opened');
                    const selectedMr = openMr || filteredMrs[0];

                    const detailedMr = await this.fetchSingleMrDetails(
                        context.apiBaseUrl,
                        currentPath,
                        selectedMr,
                        context.sharedCredential,
                    );

                    return this.parseGitLabMr(detailedMr);
                }
            }
        } catch (error) {
            this.outputChannel?.error(`[GitLabProvider] Failed to fetch MR for bookmark ${bookmark}: ${error}`);
        }
        return undefined;
    }

    private async tryUnauthenticatedRetry(
        response: Response,
        currentPath: string,
        getUrl: (path: string) => string,
        context: GitLabRequestContext,
        acquireCredential: () => Promise<AuthCredential | undefined>,
    ): Promise<{ response: Response; currentPath: string }> {
        if ((response.status === 401 || response.status === 404) && !context.sharedCredential) {
            if (this.authManager.isProviderUnavailable(this.id)) {
                if (!this.extensionPromptShown) {
                    this.extensionPromptShown = true;
                    this.promptInstallGitLabExtension();
                }
            } else {
                this.outputChannel?.error(
                    `[GitLabProvider] Unauthenticated request failed with status ${response.status}. Prompting for GitLab OAuth...`,
                );
                const promptCredential = await acquireCredential();
                if (promptCredential) {
                    const resolvedPath = await this.resolveForkPath(context.apiBaseUrl, promptCredential);
                    const retriedResponse = await this.gitlabFetch(getUrl(resolvedPath), promptCredential, {});
                    return { response: retriedResponse, currentPath: resolvedPath };
                }
            }
        }
        return { response, currentPath };
    }

    private async handleInvalidCredentialIfNeeded(status: number, context: GitLabRequestContext): Promise<void> {
        const credential = context.sharedCredential;
        if (status !== 401 || !credential) {
            return;
        }
        this.outputChannel?.error(
            `[GitLabProvider] Request failed with 401 Unauthorized using token. Stored token may be invalid or expired.`,
        );
        // Reset the in-memory credential so the next request re-resolves it.
        if (context.sharedCredential === credential) {
            context.sharedCredential = undefined;
            context.credentialPromise = null;
        }
        await this.authManager.clearInvalidCredential({ providerId: 'gitlab', credential });
    }

    private filterGitLabMrs(
        mrs: GitLabMergeRequest[],
        bookmark: string,
        bookmarkToCommitId: Map<string, string>,
    ): GitLabMergeRequest[] {
        return mrs.filter((mr) => {
            const sourceId = mr.source_project_id;
            if (sourceId) {
                return this.allowedProjectIds.size === 0 || this.allowedProjectIds.has(sourceId);
            }
            const localCommitId = bookmarkToCommitId.get(bookmark);
            if (localCommitId && mr.sha) {
                return mr.sha === localCommitId;
            }
            return false;
        });
    }

    private async fetchSingleMrDetails(
        apiBaseUrl: string,
        projectPath: string,
        selectedMr: GitLabMergeRequest,
        credential: AuthCredential | undefined,
    ): Promise<GitLabMergeRequest> {
        const singleMrUrl = `${apiBaseUrl}/projects/${encodeURIComponent(projectPath)}/merge_requests/${selectedMr.iid}`;
        try {
            const response = await this.gitlabFetch(singleMrUrl, credential, {});
            if (response.ok) {
                const parsedJson = await response.json();
                const validation = GitLabMergeRequestSchema.safeParse(parsedJson);
                if (validation.success) {
                    return validation.data;
                }
                this.outputChannel?.error(
                    `[GitLabProvider] Failed to validate single MR detail: ${validation.error.message}`,
                );
                return selectedMr;
            }
            this.outputChannel?.error(
                `[GitLabProvider] Failed to fetch single MR detail with status ${response.status}, falling back to list MR data`,
            );
            this.handle403Warning(response);
        } catch (err) {
            this.outputChannel?.error(
                `[GitLabProvider] Error fetching single MR detail: ${err}, falling back to list MR data`,
            );
        }
        return selectedMr;
    }

    /**
     * Sends a GitLab API request through the host. The host attaches the
     * credential (if any), so a stored PAT never passes through this class.
     */
    private async gitlabFetch(
        url: string,
        credential: AuthCredential | undefined,
        request: { method?: string; body?: string; signal?: AbortSignal; timeoutMs?: number },
    ): Promise<Response> {
        return this.host.http.fetch(url, {
            method: request.method,
            headers: {
                ...(request.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                'User-Agent': 'jj-view-vscode-extension',
            },
            body: request.body,
            signal: request.signal,
            timeoutMs: request.timeoutMs ?? 15000,
            auth: credential,
        });
    }

    private async resolveForkPath(apiBaseUrl: string, credential: AuthCredential | undefined): Promise<string> {
        const projectPath = this.projectPath;
        if (!projectPath) {
            return '';
        }
        if (this.resolvedProjectPath) {
            return this.resolvedProjectPath;
        }
        if (this.forkResolutionPromise && (this.forkResolutionPromiseHasCredential || !credential)) {
            return this.forkResolutionPromise;
        }
        this.forkResolutionPromiseHasCredential = !!credential;
        this.forkResolutionPromise = (async () => {
            // First resolve project IDs for all configured remote project paths
            for (const path of this.remoteProjectPaths) {
                if (path === projectPath) {
                    continue;
                }
                const projectInfo = await this.fetchProjectInfo(apiBaseUrl, path, credential);
                if (projectInfo) {
                    if (projectInfo.id) {
                        this.allowedProjectIds.add(projectInfo.id);
                    }
                    if (projectInfo.forked_from_project?.id) {
                        this.allowedProjectIds.add(projectInfo.forked_from_project.id);
                    }
                }
            }

            const projectInfo = await this.fetchProjectInfo(apiBaseUrl, projectPath, credential);
            if (projectInfo) {
                if (projectInfo.id) {
                    this.allowedProjectIds.add(projectInfo.id);
                }
                if (projectInfo.forked_from_project?.id) {
                    this.allowedProjectIds.add(projectInfo.forked_from_project.id);
                }
                if (projectInfo.forked_from_project?.path_with_namespace) {
                    this.resolvedProjectPath = projectInfo.forked_from_project.path_with_namespace;
                    this.outputChannel?.info(
                        `[GitLabProvider] Detected parent project for fork: ${this.resolvedProjectPath}`,
                    );
                } else {
                    // Mark as resolved (none) so we don't query again
                    this.resolvedProjectPath = projectPath;
                }
            }
            this.forkResolutionPromise = null;
            this.forkResolutionPromiseHasCredential = false;
            return this.resolvedProjectPath || projectPath;
        })();
        return this.forkResolutionPromise;
    }

    private async fetchProjectInfo(
        apiBaseUrl: string,
        path: string,
        credential: AuthCredential | undefined,
    ): Promise<GitLabProjectInfo | undefined> {
        const cacheKey = `${apiBaseUrl}:${path}`;
        const cached = this.projectInfoCache.get(cacheKey);
        if (cached) {
            return cached;
        }
        const inFlight = this.projectInfoPromiseCache.get(cacheKey);
        if (inFlight) {
            return inFlight;
        }

        const promise = (async () => {
            try {
                const projectUrl = `${apiBaseUrl}/projects/${encodeURIComponent(path)}`;
                const response = await this.gitlabFetch(projectUrl, credential, { timeoutMs: 10000 });
                if (response.ok) {
                    const parsedJson = await response.json();
                    const validation = GitLabProjectInfoSchema.safeParse(parsedJson);
                    if (validation.success) {
                        this.projectInfoCache.set(cacheKey, validation.data);
                        return validation.data;
                    }
                    this.outputChannel?.error(
                        `[GitLabProvider] Failed to validate project info: ${validation.error.message}`,
                    );
                    return undefined;
                }
            } catch (e) {
                this.outputChannel?.error(`[GitLabProvider] Failed to fetch project details for ${path}: ${e}`);
            } finally {
                this.projectInfoPromiseCache.delete(cacheKey);
            }
            return undefined;
        })();

        this.projectInfoPromiseCache.set(cacheKey, promise);
        return promise;
    }

    private parseGitLabMr(mr: GitLabMergeRequest): CodeForgeChangeInfo | undefined {
        const stateMap: Record<string, 'NEW' | 'MERGED' | 'ABANDONED'> = {
            opened: 'NEW',
            merged: 'MERGED',
            closed: 'ABANDONED',
            locked: 'ABANDONED',
        };

        const isDraft = mr.draft === true || mr.work_in_progress === true;
        const hasConflicts =
            mr.has_conflicts === true ||
            mr.merge_status === 'cannot_be_merged' ||
            mr.detailed_merge_status === 'conflict';
        const hasUnresolvedDiscussions =
            mr.blocking_discussions_resolved === false || mr.detailed_merge_status === 'discussions_not_resolved';

        // Treat it as mergeable if detailed_merge_status is explicitly 'mergeable'
        // or (if detailed_merge_status is absent/empty) if merge_status is 'can_be_merged'.
        const isMergeable = mr.detailed_merge_status
            ? mr.detailed_merge_status === 'mergeable'
            : mr.merge_status === 'can_be_merged';

        const submittable = !isDraft && !hasConflicts && !hasUnresolvedDiscussions && isMergeable;

        const unresolvedComments =
            mr.blocking_discussions_resolved === false || mr.detailed_merge_status === 'discussions_not_resolved'
                ? mr.user_notes_count || 1
                : 0;

        return {
            id: mr.id.toString(),
            number: mr.iid,
            displayLabel: `MR !${mr.iid}`,
            providerName: 'GitLab',
            status: stateMap[mr.state] || 'NEW',
            submittable,
            url: mr.web_url,
            unresolvedComments,
            currentRevision: mr.diff_refs?.head_sha ?? mr.sha ?? undefined,
            remoteBaseRevision: mr.diff_refs?.base_sha ?? undefined,
            remoteBaseRefName: mr.target_branch ?? undefined,
        };
    }

    public async fetchUploadedRevisionDetails(info: CodeForgeChangeInfo): Promise<UploadedRevisionDetails | undefined> {
        if (info.files !== undefined) {
            return { files: info.files, remoteDescription: info.remoteDescription };
        }
        const targetPath = this.resolvedProjectPath || this.projectPath;
        if (!this.gitlabHost || !targetPath || !info.currentRevision || info.number <= 0) {
            return undefined;
        }

        const credential = await this.getSessionCredential(false);
        const apiBaseUrl = process.env.JJ_VIEW_GITLAB_API_URL || `${this.gitlabHost}/api/v4`;
        const revision = info.currentRevision;
        const cacheKey = `${targetPath}!${info.number}@${revision}:${info.remoteBaseRevision ?? ''}`;

        return this.uploadedDetailsCache.getOrFetch(cacheKey, async () => {
            const diffsUrlForPage = (page: number) =>
                `${apiBaseUrl}/projects/${encodeURIComponent(targetPath)}/merge_requests/${info.number}/diffs?per_page=100&page=${page}`;
            const commitUrlForProject = (projPath: string) =>
                `${apiBaseUrl}/projects/${encodeURIComponent(projPath)}/repository/commits/${encodeURIComponent(revision)}`;

            const [firstDiffsResp, initialCommitResp] = await Promise.all([
                this.gitlabFetch(diffsUrlForPage(1), credential, {}),
                this.gitlabFetch(commitUrlForProject(targetPath), credential, {}),
            ]);

            if (firstDiffsResp.status === 404) {
                return undefined;
            }
            if (!firstDiffsResp.ok) {
                this.handle403Warning(firstDiffsResp);
                throw new Error(`GitLab MR diffs request failed with status ${firstDiffsResp.status}`);
            }

            const files: Record<string, UploadedRevisionFile> = {};
            const appendDiffPage = async (diffsResp: Response): Promise<string | null> => {
                const rawDiffs: unknown = await diffsResp.json();
                const parsedDiffs = z.array(GitLabMrDiffEntrySchema).safeParse(rawDiffs);
                if (!parsedDiffs.success) {
                    throw new Error(`Failed to parse GitLab MR diffs response: ${parsedDiffs.error.message}`);
                }
                for (const entry of parsedDiffs.data) {
                    if (entry.deleted_file) {
                        const deletedPath = entry.old_path || entry.new_path;
                        files[deletedPath] = {
                            status: 'D',
                            ...(entry.old_path ? { oldPath: entry.old_path } : {}),
                        };
                    } else if (entry.renamed_file) {
                        files[entry.new_path] = {
                            status: 'R',
                            ...(entry.old_path ? { oldPath: entry.old_path } : {}),
                        };
                    } else if (entry.new_file) {
                        files[entry.new_path] = { status: 'A' };
                    } else {
                        files[entry.new_path] = { status: 'M' };
                    }
                }
                const nextPage = diffsResp.headers.get('x-next-page')?.trim() ?? '';
                return nextPage.length > 0 ? nextPage : null;
            };

            let nextPageToken = await appendDiffPage(firstDiffsResp);
            for (let pageCount = 2; pageCount <= 10 && nextPageToken !== null; pageCount++) {
                const nextPageNum = Number(nextPageToken);
                if (!Number.isInteger(nextPageNum) || nextPageNum <= 1) {
                    break;
                }
                const nextResp = await this.gitlabFetch(diffsUrlForPage(nextPageNum), credential, {});
                if (nextResp.status === 404) {
                    break;
                }
                if (!nextResp.ok) {
                    this.handle403Warning(nextResp);
                    throw new Error(`GitLab MR diffs request failed with status ${nextResp.status}`);
                }
                nextPageToken = await appendDiffPage(nextResp);
            }

            let commitResp = initialCommitResp;
            if (commitResp.status === 404 && this.projectPath && this.projectPath !== targetPath) {
                commitResp = await this.gitlabFetch(commitUrlForProject(this.projectPath), credential, {});
            }

            let remoteDescription = info.remoteDescription;
            if (commitResp.ok) {
                const rawCommit: unknown = await commitResp.json();
                const parsedCommit = GitLabCommitResponseSchema.safeParse(rawCommit);
                if (parsedCommit.success && parsedCommit.data.message !== undefined) {
                    remoteDescription = parsedCommit.data.message.replace(/\r?\n$/, '');
                }
            }

            return {
                files,
                remoteDescription,
            };
        });
    }

    public async getUploadedFileContent(request: UploadedFileRequest): Promise<Uint8Array | undefined> {
        const targetPath = this.resolvedProjectPath || this.projectPath;
        if (!this.gitlabHost || !targetPath) {
            return undefined;
        }

        const credential = await this.getSessionCredential(false);
        const apiBaseUrl = process.env.JJ_VIEW_GITLAB_API_URL || `${this.gitlabHost}/api/v4`;
        const cleanPath = request.filePath.replace(/^\/+/, '');
        const cacheKey = `${targetPath}:${request.revisionId}:${cleanPath}`;

        return this.uploadedFileCache.getOrFetch(cacheKey, async () => {
            const rawUrlForProject = (projPath: string) =>
                `${apiBaseUrl}/projects/${encodeURIComponent(projPath)}/repository/files/${encodeURIComponent(cleanPath)}/raw?ref=${encodeURIComponent(request.revisionId)}`;

            let response = await this.gitlabFetch(rawUrlForProject(targetPath), credential, {});
            if (response.status === 404 && this.projectPath && this.projectPath !== targetPath) {
                response = await this.gitlabFetch(rawUrlForProject(this.projectPath), credential, {});
            }
            if (response.status === 404) {
                return undefined;
            }
            if (!response.ok) {
                this.handle403Warning(response);
                throw new Error(`GitLab file content request failed with status ${response.status}`);
            }
            return new Uint8Array(await response.arrayBuffer());
        });
    }

    public getUploadCommand(
        revision: string,
        hasBookmark?: boolean,
    ): { subcommand: string; args: string[] } | undefined {
        const args = ['push'];
        if (!hasBookmark) {
            args.push('-c', revision);
        } else {
            args.push('-r', revision);
        }
        return { subcommand: 'git', args };
    }

    public async prepareStackedChanges(stack: StackCommitNode[]): Promise<void> {
        const apiBaseUrl =
            process.env.JJ_VIEW_GITLAB_API_URL || (this.gitlabHost ? `${this.gitlabHost}/api/v4` : undefined);
        if (stack.length <= 1 || !this.projectPath || !apiBaseUrl) {
            return;
        }

        const credential = await this.getSessionCredential(true);
        if (!credential) {
            return;
        }

        const targetPath = this.resolvedProjectPath || this.projectPath;
        const projectInfo = await this.fetchProjectInfo(apiBaseUrl, targetPath, credential);
        const defaultBranch = projectInfo?.default_branch || 'main';

        const bookmarkIndexMap = new Map<string, number>();
        const bookmarkToCommitId = new Map<string, string>();
        for (let i = 0; i < stack.length; i++) {
            bookmarkIndexMap.set(stack[i].bookmark, i);
            bookmarkToCommitId.set(stack[i].bookmark, stack[i].commitId);
        }

        await Promise.all(
            stack.map(async (node, i) => {
                try {
                    const mrUrl = `${apiBaseUrl}/projects/${encodeURIComponent(targetPath)}/merge_requests?source_branch=${encodeURIComponent(node.bookmark)}&state=opened`;
                    const mrResp = await this.gitlabFetch(mrUrl, credential, {});
                    if (!mrResp.ok) {
                        return;
                    }

                    const parsed = (await mrResp.json()) as unknown;
                    const listValidation = GitLabMergeRequestSchema.array().safeParse(parsed);
                    if (!listValidation.success || listValidation.data.length === 0) {
                        return;
                    }

                    const filteredMrs = this.filterGitLabMrs(listValidation.data, node.bookmark, bookmarkToCommitId);
                    if (filteredMrs.length === 0) {
                        return;
                    }

                    const existingMr = filteredMrs[0];
                    const baseIndex = existingMr.target_branch
                        ? bookmarkIndexMap.get(existingMr.target_branch)
                        : undefined;
                    if (baseIndex !== undefined && baseIndex > i) {
                        this.outputChannel?.info?.(
                            `[GitLabProvider] Preemptively retargeting MR !${existingMr.iid} (${node.bookmark}) from ${existingMr.target_branch} to ${defaultBranch} before push to avoid forge auto-closure`,
                        );
                        const updateUrl = `${apiBaseUrl}/projects/${encodeURIComponent(targetPath)}/merge_requests/${existingMr.iid}`;
                        const updateResp = await this.gitlabFetch(updateUrl, credential, {
                            method: 'PUT',
                            body: JSON.stringify({ target_branch: defaultBranch }),
                        });
                        if (!updateResp.ok) {
                            this.outputChannel?.warn?.(
                                `[GitLabProvider] Preemptive retarget of MR !${existingMr.iid} returned ${updateResp.status}: ${updateResp.statusText}`,
                            );
                        }
                    }
                } catch (err: unknown) {
                    const msg = err instanceof Error ? err.message : String(err);
                    this.outputChannel?.warn?.(
                        `[GitLabProvider] Failed during preemptive retarget check for ${node.bookmark}: ${msg}`,
                    );
                }
            }),
        );
    }

    public async syncStackedChanges(stack: StackCommitNode[]): Promise<StackSyncResult> {
        const result: StackSyncResult = { created: [], retargeted: [], unchanged: [] };
        const apiBaseUrl =
            process.env.JJ_VIEW_GITLAB_API_URL || (this.gitlabHost ? `${this.gitlabHost}/api/v4` : undefined);
        if (stack.length === 0 || !this.projectPath || !apiBaseUrl) {
            return result;
        }

        const credential = await this.getSessionCredential(true);
        if (!credential) {
            this.outputChannel?.warn('[GitLabProvider] No session token available for syncStackedChanges');
            return result;
        }

        const targetPath = this.resolvedProjectPath || this.projectPath;
        const projectInfo = await this.fetchProjectInfo(apiBaseUrl, targetPath, credential);
        const defaultBranch = projectInfo?.default_branch || 'main';

        const bookmarkToCommitId = new Map<string, string>();
        for (const node of stack) {
            bookmarkToCommitId.set(node.bookmark, node.commitId);
        }

        type MrQueryResult = { mr?: GitLabMergeRequest; error?: string };
        const queryResults = await Promise.all(
            stack.map(async (node): Promise<MrQueryResult> => {
                try {
                    // Query existing open MR for this bookmark
                    const mrUrl = `${apiBaseUrl}/projects/${encodeURIComponent(targetPath)}/merge_requests?source_branch=${encodeURIComponent(node.bookmark)}&state=opened`;
                    const mrResp = await this.gitlabFetch(mrUrl, credential, {});

                    if (!mrResp.ok) {
                        this.handle403Warning(mrResp);
                        const msg = `Failed to query merge requests for ${node.bookmark}: ${mrResp.status} ${mrResp.statusText}`;
                        this.outputChannel?.warn?.(`[GitLabProvider] ${msg}`);
                        return { error: msg };
                    }

                    const parsed = (await mrResp.json()) as unknown;
                    const listValidation = GitLabMergeRequestSchema.array().safeParse(parsed);
                    if (listValidation.success && listValidation.data.length > 0) {
                        const filteredMrs = this.filterGitLabMrs(
                            listValidation.data,
                            node.bookmark,
                            bookmarkToCommitId,
                        );
                        if (filteredMrs.length > 0) {
                            return { mr: filteredMrs[0] };
                        }
                    }
                    return {};
                } catch (err: unknown) {
                    const msg = err instanceof Error ? err.message : String(err);
                    this.outputChannel?.warn?.(`[GitLabProvider] Failed to query MR for ${node.bookmark}: ${msg}`);
                    return { error: msg };
                }
            }),
        );

        for (let i = 0; i < stack.length; i++) {
            const node = stack[i];
            const expectedTarget = i === 0 ? defaultBranch : stack[i - 1].bookmark;
            const { mr: existingMr, error: queryError } = queryResults[i];

            if (queryError) {
                this.outputChannel?.warn?.(
                    `[GitLabProvider] Skipping sync for ${node.bookmark} due to query error: ${queryError}`,
                );
                continue;
            }

            try {
                if (existingMr) {
                    if (existingMr.target_branch !== expectedTarget) {
                        const updateUrl = `${apiBaseUrl}/projects/${encodeURIComponent(targetPath)}/merge_requests/${existingMr.iid}`;
                        const updateResp = await this.gitlabFetch(updateUrl, credential, {
                            method: 'PUT',
                            body: JSON.stringify({ target_branch: expectedTarget }),
                        });
                        if (!updateResp.ok) {
                            this.handle403Warning(updateResp);
                            throw new Error(`Failed to update merge request target branch: ${updateResp.statusText}`);
                        }
                        result.retargeted.push({
                            changeId: node.changeId,
                            prNumber: existingMr.iid,
                            url: existingMr.web_url,
                            oldBase: existingMr.target_branch ?? '',
                            newBase: expectedTarget,
                        });
                    } else {
                        result.unchanged.push({
                            changeId: node.changeId,
                            prNumber: existingMr.iid,
                        });
                    }
                    continue;
                }

                const lines = node.description.trim().split('\n');
                const title = lines[0]?.trim() || `Commit ${node.changeId.slice(0, 8)}`;
                const description = lines.slice(1).join('\n').trim();

                const createUrl = `${apiBaseUrl}/projects/${encodeURIComponent(targetPath)}/merge_requests`;
                const createResp = await this.gitlabFetch(createUrl, credential, {
                    method: 'POST',
                    body: JSON.stringify({
                        source_branch: node.bookmark,
                        target_branch: expectedTarget,
                        title,
                        description,
                    }),
                });
                if (!createResp.ok) {
                    this.handle403Warning(createResp);
                    throw new Error(`Failed to create merge request: ${createResp.statusText}`);
                }
                const createdJson = (await createResp.json()) as unknown;
                const validation = GitLabMergeRequestSchema.safeParse(createdJson);
                if (!validation.success) {
                    throw new Error(`Failed to validate created merge request: ${validation.error.message}`);
                }
                const createdMr = validation.data;
                result.created.push({
                    changeId: node.changeId,
                    prNumber: createdMr.iid,
                    url: createdMr.web_url,
                    base: expectedTarget,
                    head: node.bookmark,
                });
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                this.outputChannel?.warn?.(`[GitLabProvider] Failed to sync MR for ${node.bookmark}: ${msg}`);
            }
        }

        return result;
    }

    private handle403Warning(response: Response) {
        if (response.status === 403 && !this.hasWarned403) {
            this.hasWarned403 = true;
            const oauthScopes = response.headers.get('x-oauth-scopes');
            if (oauthScopes) {
                const scopes = oauthScopes.split(',').map((s) => s.trim().toLowerCase());
                const hasRequired = scopes.some((s) => s === 'api' || s === 'read_api' || s.includes('merge_request'));
                if (!hasRequired) {
                    void this.host?.ui.showWarning(
                        t(
                            "GitLab request failed (403 Forbidden). The provided token has scopes [{0}] but requires 'Merge Request' read/write permissions or 'api' scope.",
                            oauthScopes,
                        ),
                    );
                }
            } else {
                void this.host?.ui.showWarning(
                    t(
                        "GitLab request failed (403 Forbidden). Please check that your token has 'Merge Request' read/write permissions or 'api' scope.",
                    ),
                );
            }
        }
    }

    public async getCommentThreads(changeId: string, signal?: AbortSignal): Promise<CodeForgeCommentThread[]> {
        const changeInfo = Array.from(this.cache.values()).find((info) => info.id === changeId);
        if (!changeInfo) {
            return [];
        }
        const credential = await this.getSessionCredential(false);
        const { projectPath } = this;
        if (!this.gitlabHost || !projectPath) {
            return [];
        }

        const apiBaseUrl = process.env.JJ_VIEW_GITLAB_API_URL || `${this.gitlabHost}/api/v4`;
        const url = `${apiBaseUrl}/projects/${encodeURIComponent(projectPath)}/merge_requests/${changeInfo.number}/discussions?per_page=100`;

        const response = await this.gitlabFetch(url, credential, { signal });

        if (!response.ok) {
            throw new Error(`Failed to fetch GitLab discussions: ${response.statusText}`);
        }

        const rawDiscussions = (await response.json()) as GitLabDiscussionGql[];
        const threads: CodeForgeCommentThread[] = [];

        for (const disc of rawDiscussions) {
            const notes = (disc.notes || []).filter((n) => !n.system);
            if (notes.length === 0) {
                continue;
            }

            const firstNote = notes[0];
            const comments: CodeForgeComment[] = notes.map((n) => ({
                id: n.id.toString(),
                author: {
                    name: n.author?.name || t('Unknown'),
                    username: n.author?.username,
                    avatarUrl: n.author?.avatar_url,
                },
                body: n.body,
                createdAt: n.created_at,
            }));

            threads.push({
                id: disc.id,
                filePath: firstNote.position?.new_path || undefined,
                line: firstNote.position?.new_line || undefined,
                isResolved: notes.every((n) => n.resolved !== false),
                ...(firstNote.position?.head_sha ? { metadata: { commitId: firstNote.position.head_sha } } : {}),
                comments,
            });
        }

        return threads;
    }

    public async replyToCommentThread(
        changeId: string,
        thread: CodeForgeCommentThread,
        body: string,
        resolved?: boolean,
    ): Promise<CodeForgeComment> {
        const changeInfo = Array.from(this.cache.values()).find((info) => info.id === changeId);
        if (!changeInfo) {
            throw new Error(t('Change not found in cache'));
        }
        const credential = await this.getSessionCredential(false);
        const projectPath = this.projectPath;
        if (!this.gitlabHost || !projectPath) {
            throw new Error(t('GitLab provider not fully configured'));
        }

        const apiBaseUrl = process.env.JJ_VIEW_GITLAB_API_URL || `${this.gitlabHost}/api/v4`;
        const url = `${apiBaseUrl}/projects/${encodeURIComponent(projectPath)}/merge_requests/${changeInfo.number}/discussions/${thread.id}/notes`;

        const response = await this.gitlabFetch(url, credential, {
            method: 'POST',
            body: JSON.stringify({ body }),
        });

        if (!response.ok) {
            throw new Error(t('Failed to post GitLab reply: {0}', response.statusText));
        }

        const note = (await response.json()) as GitLabNoteGql;

        if (resolved !== undefined) {
            await this.resolveCommentThread(changeId, thread, resolved);
        }

        return {
            id: note.id.toString(),
            author: {
                name: note.author?.name || t('Unknown'),
                username: note.author?.username,
                avatarUrl: note.author?.avatar_url,
            },
            body: note.body,
            createdAt: note.created_at,
        };
    }

    public async resolveCommentThread(
        changeId: string,
        thread: CodeForgeCommentThread,
        resolved: boolean,
    ): Promise<void> {
        const changeInfo = Array.from(this.cache.values()).find((info) => info.id === changeId);
        if (!changeInfo) {
            throw new Error(t('Change not found in cache'));
        }
        const credential = await this.getSessionCredential(false);
        const projectPath = this.projectPath;
        if (!this.gitlabHost || !projectPath) {
            throw new Error(t('GitLab provider not fully configured'));
        }

        const apiBaseUrl = process.env.JJ_VIEW_GITLAB_API_URL || `${this.gitlabHost}/api/v4`;
        const url = `${apiBaseUrl}/projects/${encodeURIComponent(projectPath)}/merge_requests/${changeInfo.number}/discussions/${thread.id}`;

        const response = await this.gitlabFetch(`${url}?resolved=${resolved}`, credential, { method: 'PUT' });

        if (!response.ok) {
            throw new Error(t('Failed to toggle resolved status: {0}', response.statusText));
        }
    }

    public clearCache(): void {
        this.cache.clear();
        this.contentSyncCache.clear();
        void this.uploadedDetailsCache.clear();
        void this.uploadedFileCache.clear();
        this.projectInfoCache.clear();
        this.projectInfoPromiseCache.clear();
        this.resolvedProjectPath = undefined;
        this.allowedProjectIds.clear();
        this.remoteProjectPaths.clear();
        this.forkResolutionPromise = null;
        this.forkResolutionPromiseHasCredential = false;
        this.hasWarned403 = false;
        this._onDidUpdate.fire();
    }

    public activate(): void {
        this.authManager.setProviderUnavailable(this.id, false);
        this.extensionPromptShown = false;
        this.hasWarned403 = false;
        this.outputChannel?.info('[GitLabProvider] Activated');
    }

    public deactivate(): void {
        this.outputChannel?.info('[GitLabProvider] Deactivated');
    }

    public dispose(): void {
        this._onDidUpdate.dispose();
    }

    private async getSessionCredential(prompt = false): Promise<AuthCredential | undefined> {
        return this.authManager.getSessionCredential(this.id, {
            scopes: ['api'],
            envTokenKey: 'JJ_VIEW_GITLAB_TOKEN',
            secretTokenKey: 'gitlab_token',
            promptMessage: t("GitLab authentication is required to fetch MR status for '{0}'.", this.projectPath ?? ''),
            signInLabel: t('Sign In (OAuth)'),
            prompt,
            alternativeChoice: {
                label: t('Enter PAT'),
                execute: () => this.promptForPat(),
            },
            shouldSkipPrompt: () => {
                const hasGitLabExtension = !!this.host?.extensions?.hasExtension(GITLAB_EXTENSION_ID);
                return this.authManager.isProviderUnavailable(this.id) && !hasGitLabExtension;
            },
            extensionInstaller: GITLAB_EXTENSION_INSTALLER,
        });
    }

    public async promptForPat(): Promise<AuthResult> {
        return this.authManager.promptForPat({
            providerId: this.id,
            displayName: this.displayName,
            secretTokenKey: 'gitlab_token',
            prompt: t(
                "Enter your GitLab Personal Access Token (PAT). Requires 'Merge Request' read/write permissions or 'api' scope.",
            ),
            placeHolder: 'glpat-...',
            clearCache: () => this.clearCache(),
        });
    }

    public async hasAuth(): Promise<boolean> {
        if (process.env.JJ_VIEW_GITLAB_TOKEN) {
            return true;
        }
        try {
            if (await this.authManager.secrets.has('gitlab_token')) {
                return true;
            }
        } catch {}
        return this.authManager.hasOAuthSession(this.id, ['api']);
    }

    public async getAuthManageItems(): Promise<AuthManageItem[]> {
        return this.authManager.getAuthManageItems(this.id, {
            displayName: this.displayName,
            scopes: ['api'],
            envTokenKey: 'JJ_VIEW_GITLAB_TOKEN',
            secretTokenKey: 'gitlab_token',
            hasAuth: () => this.hasAuth(),
            clearCache: () => this.clearCache(),
            promptForPat: () => this.promptForPat(),
            extensionInstaller: GITLAB_EXTENSION_INSTALLER,
        });
    }
}
