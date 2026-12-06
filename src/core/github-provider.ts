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
import { isGheCloudHostname, normalizeGheCloudHostname, normalizeRemoteHttpUrl } from '../utils/remote-url-utils';
import type { AuthCredential, AuthResult, CodeForgeAuthManager } from './code-forge-auth';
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
import {
    decodeBase64ToUint8Array,
    getBookmarkCachedChangeInfo,
    resolveUploadedAndVerifyBookmarkSync,
} from './code-forge-sync-utils';
import { type Event, EventEmitter } from './host/events';
import type { HostEnvironment } from './host/host-environment';
import type { JjService } from './jj-service';
import type { CodeForgeChangeInfo } from './jj-types';
import { t } from './l10n';

export const GitHubPrNodeSchema = z.object({
    id: z.string(),
    number: z.number(),
    state: z.string(),
    mergeable: z.string(),
    reviewDecision: z.string().nullable().optional(),
    url: z.string(),
    baseRefName: z.string().nullable().optional(),
    baseRefOid: z.string().nullable().optional(),
    headRepository: z
        .object({
            owner: z.object({
                login: z.string(),
            }),
        })
        .nullable()
        .optional(),
    reviewThreads: z
        .object({
            nodes: z
                .array(
                    z.object({
                        isResolved: z.boolean(),
                    }),
                )
                .optional(),
        })
        .optional(),
    commits: z
        .object({
            nodes: z
                .array(
                    z.object({
                        commit: z
                            .object({
                                oid: z.string(),
                                message: z.string(),
                                parents: z
                                    .object({
                                        nodes: z
                                            .array(
                                                z.object({
                                                    oid: z.string(),
                                                }),
                                            )
                                            .optional(),
                                    })
                                    .optional(),
                                statusCheckRollup: z
                                    .object({
                                        state: z.string(),
                                    })
                                    .nullable()
                                    .optional(),
                            })
                            .optional(),
                    }),
                )
                .optional(),
        })
        .optional(),
});
export type GitHubPrNode = z.infer<typeof GitHubPrNodeSchema>;

export const GitHubGqlResponseSchema = z.object({
    errors: z.array(z.unknown()).optional(),
    data: z
        .object({
            repository: z
                .object({
                    parent: z
                        .record(
                            z.string(),
                            z.object({
                                nodes: z.array(GitHubPrNodeSchema).optional(),
                            }),
                        )
                        .nullable()
                        .optional(),
                })
                .catchall(z.unknown())
                .optional(),
        })
        .optional(),
});
export type GitHubGqlResponse = z.infer<typeof GitHubGqlResponseSchema>;

export const GitHubAliasSchema = z
    .object({
        nodes: z.array(GitHubPrNodeSchema).optional(),
    })
    .nullable()
    .optional();

interface GitHubAuthorGql {
    login: string;
    avatarUrl?: string;
}

interface GitHubCommentGql {
    id: string;
    body: string;
    createdAt: string;
    author?: GitHubAuthorGql | null;
}

interface GitHubReviewThreadNodeGql {
    id: string;
    isResolved: boolean;
    path: string;
    line?: number | null;
    comments: {
        nodes?: (GitHubCommentGql | null)[] | null;
    };
}

interface GitHubCommentsNodeResponseGql {
    data?: {
        node?: {
            reviewThreads?: {
                nodes?: (GitHubReviewThreadNodeGql | null)[] | null;
            } | null;
        } | null;
    } | null;
    errors?: unknown[] | null;
}

interface GitHubReplyResponseGql {
    data?: {
        addPullRequestReviewThreadReply?: {
            comment?: GitHubCommentGql | null;
        } | null;
    } | null;
    errors?: unknown[] | null;
}

export const GitHubRepoMetadataSchema = z.object({
    data: z
        .object({
            repository: z
                .object({
                    id: z.string(),
                    defaultBranchRef: z
                        .object({
                            name: z.string(),
                        })
                        .nullable()
                        .optional(),
                })
                .nullable()
                .optional(),
        })
        .nullable()
        .optional(),
    errors: z.array(z.unknown()).nullable().optional(),
});
export type GitHubRepoMetadataGql = z.infer<typeof GitHubRepoMetadataSchema>;

class GitHubUnauthorizedError extends Error {}

export const GitHubForkCheckSchema = z.object({
    data: z
        .object({
            repository: z.object({ isFork: z.boolean() }).nullable().optional(),
        })
        .nullable()
        .optional(),
    errors: z.array(z.unknown()).nullable().optional(),
});

export const GitHubStackedPrNodeSchema = z.object({
    id: z.string(),
    number: z.number(),
    url: z.string(),
    baseRefName: z.string(),
    headRefName: z.string().nullable().optional(),
    headRepository: z
        .object({
            owner: z
                .object({
                    login: z.string(),
                })
                .optional(),
        })
        .nullable()
        .optional(),
});
export type GitHubStackedPrNode = z.infer<typeof GitHubStackedPrNodeSchema>;

export const GitHubStackedPrsResponseSchema = z.object({
    data: z
        .object({
            repository: z
                .record(
                    z.string(),
                    z
                        .object({
                            nodes: z.array(GitHubStackedPrNodeSchema.nullable()).optional(),
                        })
                        .nullable()
                        .optional(),
                )
                .nullable()
                .optional(),
        })
        .nullable()
        .optional(),
    errors: z.array(z.unknown()).nullable().optional(),
});
export type GitHubStackedPrsResponseGql = z.infer<typeof GitHubStackedPrsResponseSchema>;

export const GitHubCreatePrResponseSchema = z.object({
    data: z
        .object({
            createPullRequest: z
                .object({
                    pullRequest: GitHubStackedPrNodeSchema.nullable().optional(),
                })
                .nullable()
                .optional(),
        })
        .nullable()
        .optional(),
    errors: z.array(z.unknown()).nullable().optional(),
});
export type GitHubCreatePrResponseGql = z.infer<typeof GitHubCreatePrResponseSchema>;

export const GitHubUpdatePrResponseSchema = z.object({
    data: z
        .object({
            updatePullRequest: z
                .object({
                    pullRequest: GitHubStackedPrNodeSchema.nullable().optional(),
                })
                .nullable()
                .optional(),
        })
        .nullable()
        .optional(),
    errors: z.array(z.unknown()).nullable().optional(),
});
export type GitHubUpdatePrResponseGql = z.infer<typeof GitHubUpdatePrResponseSchema>;

export const GitHubStackRecordSchema = z.object({
    number: z.number().optional(),
    stack_number: z.number().optional(),
    pull_requests: z
        .array(
            z.union([
                z.number(),
                z.object({
                    number: z.number(),
                }),
            ]),
        )
        .nullable()
        .optional(),
});
export type GitHubStackRecord = z.infer<typeof GitHubStackRecordSchema>;

const GitHubPullRequestFileSchema = z.object({
    filename: z.string(),
    previous_filename: z.string().optional(),
    status: z.string(),
    sha: z.string().nullable().optional(),
});

const GitHubBlobResponseSchema = z.object({
    content: z.string().optional(),
    encoding: z.string().optional(),
});

const GITHUB_STATUS_MAP: Readonly<Record<string, string>> = {
    added: 'A',
    removed: 'D',
    renamed: 'R',
    copied: 'C',
    modified: 'M',
};

export class GitHubProvider implements CodeForgeProvider {
    public readonly id = 'github';
    public readonly displayName = 'GitHub';
    public readonly changeTerm = 'PR' as const;
    public readonly uploadModel = 'branch-stack' as const;
    public readonly priority = 10;
    public readonly isAuthManageable = true;

    private cache = new Map<string, CodeForgeChangeInfo>();
    private contentSyncCache = new LruCache<string, boolean>({ maxEntries: 500 });
    private prOwnerRepoByKey = new LruCache<string, { owner: string; repo: string }>({ maxEntries: 500 });
    private uploadedDetailsCache = new AsyncCache<string, UploadedRevisionDetails | undefined>({
        ttl: Duration.minutes(5),
        maxEntries: 200,
        keepStaleOnError: true,
    });
    private uploadedBlobCache = new AsyncCache<string, Uint8Array | undefined>({
        ttl: Duration.minutes(10),
        maxEntries: 200,
        keepStaleOnError: true,
    });
    private githubHost: string | undefined;
    private owner: string | undefined;
    private repo: string | undefined;
    private allowedOwners = new Set<string>();
    private lastOAuthHostMatch = false;
    private forkCheck: { key: string; isFork: Promise<boolean> } | undefined;

    private _onDidUpdate = new EventEmitter<void>();
    public readonly onDidUpdate: Event<void> = this._onDidUpdate.event;

    constructor(
        private readonly authManager: CodeForgeAuthManager,
        private outputChannel: LoggerChannel,
        private readonly host: HostEnvironment,
    ) {
        this.authManager.registerProvider(this.id);
    }

    /**
     * Sends a GitHub API request through the host. The host attaches the
     * credential, so a stored PAT never passes through this class.
     */
    private async githubFetch(
        url: string,
        credential: AuthCredential,
        request: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal },
    ): Promise<Response> {
        return this.host.http.fetch(url, {
            method: request.method,
            headers: {
                ...(request.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                'User-Agent': 'jj-view-vscode-extension',
                ...request.headers,
            },
            body: request.body,
            signal: request.signal,
            timeoutMs: 15000,
            auth: credential,
        });
    }

    public async detect(_workspaceRoot: string, remotes: GitRemote[]): Promise<boolean> {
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
        const configuredHost = this.getConfiguredHost();
        const prioritized = [...remotes].sort((a, b) => remotePriority(a.name) - remotePriority(b.name));

        let detected: { host: string; owner: string; repo: string } | undefined;
        for (const remote of prioritized) {
            const parsed = this.parseGitHubUrl(remote.url, configuredHost);
            if (parsed) {
                detected = parsed;
                break;
            }
        }

        if (!detected) {
            if (this.githubHost || this.owner || this.repo) {
                this.clearCache();
            }
            this.githubHost = undefined;
            this.owner = undefined;
            this.repo = undefined;
            this.allowedOwners.clear();
            this.lastOAuthHostMatch = false;
            return false;
        }

        const nextAllowedOwners = new Set<string>();
        for (const remote of remotes) {
            const parsed = this.parseGitHubUrl(remote.url, configuredHost);
            if (parsed && parsed.host === detected.host) {
                nextAllowedOwners.add(parsed.owner.toLowerCase());
            }
        }
        this.allowedOwners = nextAllowedOwners;

        const shouldClearCache =
            (this.githubHost ?? 'https://github.com') !== detected.host ||
            this.owner !== detected.owner ||
            this.repo !== detected.repo;
        const hostTransitioned = this.githubHost !== detected.host;
        if (shouldClearCache) {
            this.clearCache();
        }
        this.githubHost = detected.host;
        this.owner = detected.owner;
        this.repo = detected.repo;

        const scopeId = this.authScopeId;
        this.authManager.registerProvider(scopeId);
        const oauthMatch = this.isEnterpriseOAuthHostMatch(detected.host);
        if (hostTransitioned || oauthMatch !== this.lastOAuthHostMatch) {
            this.authManager.setProviderUnavailable(scopeId, false);
        }
        this.lastOAuthHostMatch = oauthMatch;

        this.outputChannel?.info(
            `[GitHubProvider] Detected GitHub repo: ${this.owner}/${this.repo} (${this.githubHost})`,
        );
        return true;
    }

    private getConfiguredHost(): string | undefined {
        const configured =
            this.host.config.get<string>('github.host')?.trim() ||
            this.host.auth.getProviderHost?.('github-enterprise')?.trim();
        if (!configured) {
            return undefined;
        }
        return normalizeRemoteHttpUrl(configured);
    }

    private isEnterpriseHost(hostUrl: string | undefined = this.githubHost): boolean {
        if (!hostUrl) {
            return false;
        }
        try {
            return new URL(hostUrl).hostname.toLowerCase() !== 'github.com';
        } catch {
            return false;
        }
    }

    private getHostKey(hostUrl: string | undefined = this.githubHost): string | undefined {
        if (!hostUrl) {
            return undefined;
        }
        try {
            return new URL(hostUrl).host.toLowerCase();
        } catch {
            return undefined;
        }
    }

    private getScopeId(hostUrl: string | undefined = this.githubHost): string {
        const hostKey = this.getHostKey(hostUrl);
        if (this.isEnterpriseHost(hostUrl) && hostKey) {
            return `${this.id}:${hostKey}`;
        }
        return this.id;
    }

    public get authScopeId(): string {
        return this.getScopeId(this.githubHost);
    }

    private getSecretTokenKey(hostUrl: string | undefined = this.githubHost): string {
        const hostKey = this.getHostKey(hostUrl);
        if (this.isEnterpriseHost(hostUrl) && hostKey) {
            return `github_token:${hostKey}`;
        }
        return 'github_token';
    }

    private getEnvTokenKey(hostUrl: string | undefined = this.githubHost): string {
        return this.isEnterpriseHost(hostUrl) ? 'JJ_VIEW_GITHUB_ENTERPRISE_TOKEN' : 'JJ_VIEW_GITHUB_TOKEN';
    }

    private isEnterpriseOAuthHostMatch(hostUrl: string | undefined = this.githubHost): boolean {
        if (!this.isEnterpriseHost(hostUrl) || !hostUrl) {
            return false;
        }
        const rawProviderHost = this.host.auth.getProviderHost?.('github-enterprise')?.trim();
        const normalizedProviderHost = rawProviderHost ? normalizeRemoteHttpUrl(rawProviderHost) : undefined;
        if (!normalizedProviderHost) {
            return false;
        }
        try {
            return new URL(normalizedProviderHost).origin.toLowerCase() === new URL(hostUrl).origin.toLowerCase();
        } catch {
            return false;
        }
    }

    private parseOwnerRepoSegments(rawPath: string): { owner: string; repo: string } | undefined {
        const cleanPath = rawPath.replace(/^\/+|\/+$/g, '');
        const parts = cleanPath.split('/');
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
            return undefined;
        }
        return { owner: parts[0], repo: parts[1] };
    }

    private parseGitHubUrl(
        url: string,
        configuredHost?: string,
    ): { host: string; owner: string; repo: string } | undefined {
        let cleanUrl = url.trim().replace(/\/+$/, '');
        if (!cleanUrl) {
            return undefined;
        }
        if (cleanUrl.toLowerCase().endsWith('.git')) {
            cleanUrl = cleanUrl.slice(0, -4).replace(/\/+$/, '');
        }

        let urlHost: string;
        let rawPath: string;
        if (/^(?:https?|ssh|git):\/\//i.test(cleanUrl)) {
            try {
                const parsed = new URL(cleanUrl);
                urlHost = parsed.hostname;
                rawPath = parsed.pathname;
            } catch {
                return undefined;
            }
        } else if (!cleanUrl.includes('://')) {
            const scpMatch = /^(?:[^:/@\s]+@)?([^:/\s]+):(.+)$/.exec(cleanUrl);
            if (!scpMatch || scpMatch[1].length <= 1) {
                return undefined;
            }
            urlHost = scpMatch[1];
            rawPath = scpMatch[2];
        } else {
            return undefined;
        }

        const lowerHost = urlHost.toLowerCase();
        if (configuredHost) {
            try {
                const configuredUrl = new URL(configuredHost);
                if (lowerHost === configuredUrl.hostname.toLowerCase()) {
                    const configuredPath = configuredUrl.pathname.replace(/^\/+|\/+$/g, '');
                    let relativePath = rawPath.replace(/^\/+|\/+$/g, '');
                    if (configuredPath) {
                        if (!relativePath.toLowerCase().startsWith(`${configuredPath.toLowerCase()}/`)) {
                            return undefined;
                        }
                        relativePath = relativePath.slice(configuredPath.length + 1);
                    }
                    const ownerRepo = this.parseOwnerRepoSegments(relativePath);
                    return ownerRepo ? { host: configuredHost, ...ownerRepo } : undefined;
                }
            } catch {
                // Ignore invalid configured host URL and fall back to public GitHub / *.ghe.com detection.
            }
        }

        if (lowerHost === 'github.com') {
            const ownerRepo = this.parseOwnerRepoSegments(rawPath);
            return ownerRepo ? { host: 'https://github.com', ...ownerRepo } : undefined;
        }

        const gheCloudHost = normalizeGheCloudHostname(lowerHost);
        if (gheCloudHost) {
            const ownerRepo = this.parseOwnerRepoSegments(rawPath);
            return ownerRepo ? { host: `https://${gheCloudHost}`, ...ownerRepo } : undefined;
        }

        return undefined;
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
        if (!this.owner || !this.repo || changes.length === 0) {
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
        const BATCH_SIZE = 20;
        const batches = chunkArray(bookmarkArray, BATCH_SIZE);

        let changed = false;

        const processBatch = async (batch: string[]): Promise<void> => {
            try {
                const fetchedInfoMap = await this.fetchBatchFromNetwork(batch, bookmarkToCommitId);
                for (const bookmark of batch) {
                    const info = fetchedInfoMap.get(bookmark);
                    const oldInfo = this.cache.get(bookmark);

                    if (info) {
                        const target = this.resolvePrOwnerRepo(info);
                        if (target) {
                            if (info.id) {
                                this.prOwnerRepoByKey.set(info.id, target);
                            }
                            if (info.number > 0) {
                                this.prOwnerRepoByKey.set(String(info.number), target);
                            }
                        }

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
                this.outputChannel?.error(`[GitHubProvider] Failed to fetch statuses for batch: ${error}`);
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
        // Snapshot host/repo before awaiting credentials so concurrent detect() cannot send a token to the wrong host.
        const { owner, repo, githubHost } = this;
        if (!owner || !repo) {
            return results;
        }
        const credential = await this.getSessionCredential(githubHost);
        if (!credential || this.githubHost !== githubHost || this.owner !== owner || this.repo !== repo) {
            return results;
        }

        const apiUrl = this.getGraphqlApiUrl(githubHost);
        const scopeId = this.getScopeId(githubHost);
        const includeParent = await this.isForkRepo(apiUrl, credential, owner, repo, scopeId);

        const aliasQueries = bookmarkNames.map((name, index) => {
            const alias = `pr_${index}`;
            const escapedName = JSON.stringify(name);
            return `${alias}: pullRequests(first: 10, headRefName: ${escapedName}, orderBy: { field: CREATED_AT, direction: DESC }) {
                nodes {
                    id
                    number
                    state
                    url
                    mergeable
                    reviewDecision
                    baseRefName
                    baseRefOid
                    headRefName
                    headRepository {
                        owner {
                            login
                        }
                    }
                    # commits(last: 1) fetches the last commit in chronological order,
                    # which is the HEAD (latest) commit of the PR.
                    commits(last: 1) {
                        nodes {
                            commit {
                                oid
                                message
                                parents(first: 10) {
                                    nodes {
                                        oid
                                    }
                                }
                                statusCheckRollup {
                                    state
                                }
                            }
                        }
                    }
                    reviewThreads(first: 100) {
                        nodes {
                            isResolved
                        }
                    }
                }
            }`;
        });

        // GitHub prices a query from its text, so a `parent` block costs the same when it resolves to null.
        const parentBlock = includeParent ? `parent {\n${aliasQueries.join('\n')}\n}` : '';
        const query = `
        query($owner: String!, $name: String!) {
            repository(owner: $owner, name: $name) {
                ${parentBlock}
                ${aliasQueries.join('\n')}
            }
        }
        `;

        const response = await this.githubFetch(apiUrl, credential, {
            method: 'POST',
            body: JSON.stringify({
                query,
                variables: {
                    owner,
                    name: repo,
                },
            }),
        });

        if (response.status === 401) {
            await this.clearInvalidCredential(credential, scopeId);
        }

        if (!response.ok) {
            throw new Error(`GraphQL request failed with status: ${response.statusText}`);
        }

        const parsedJson = await response.json();
        const validation = GitHubGqlResponseSchema.safeParse(parsedJson);
        if (!validation.success) {
            throw new Error(`Failed to validate GraphQL response: ${validation.error.message}`);
        }

        const json = validation.data;
        if (json.errors) {
            throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
        }

        const repoData = json.data?.repository;
        if (repoData) {
            const filterPrNodes = (nodes?: GitHubPrNode[], localCommitId?: string) => {
                return (nodes || []).filter((pr) => {
                    const headOwner = pr.headRepository?.owner?.login;
                    if (headOwner) {
                        return this.allowedOwners.size === 0 || this.allowedOwners.has(headOwner.toLowerCase());
                    }
                    if (localCommitId && pr.commits?.nodes?.[0]?.commit?.oid) {
                        return pr.commits.nodes[0].commit.oid === localCommitId;
                    }
                    return false;
                });
            };

            for (let i = 0; i < bookmarkNames.length; i++) {
                const alias = `pr_${i}`;
                const parentPrNodes = repoData.parent?.[alias]?.nodes;
                const prData = repoData[alias];
                const parsedAlias = GitHubAliasSchema.safeParse(prData);
                const prNodes = parsedAlias.success ? parsedAlias.data?.nodes : undefined;

                const localCommitId = bookmarkToCommitId.get(bookmarkNames[i]);
                const filteredParentNodes = filterPrNodes(parentPrNodes, localCommitId);
                const filteredChildNodes = filterPrNodes(prNodes, localCommitId);
                const chosenPrNodes = filteredParentNodes.length > 0 ? filteredParentNodes : filteredChildNodes;

                if (chosenPrNodes.length > 0) {
                    const openPr = chosenPrNodes.find((pr) => pr.state === 'OPEN');
                    const pr = openPr || chosenPrNodes[0];
                    const info = this.parseGitHubPr(pr);
                    if (info) {
                        results.set(bookmarkNames[i], info);
                    }
                }
            }
        }

        return results;
    }

    private parseGitHubPr(pr: GitHubPrNode): CodeForgeChangeInfo | undefined {
        const stateMap: Record<string, 'NEW' | 'MERGED' | 'ABANDONED'> = {
            OPEN: 'NEW',
            MERGED: 'MERGED',
            CLOSED: 'ABANDONED',
        };

        const unresolvedComments = pr.reviewThreads?.nodes?.filter((t) => !t.isResolved).length || 0;
        const commitNode = pr.commits?.nodes?.[0]?.commit;
        const currentRevision = commitNode?.oid;
        const remoteParents = commitNode?.parents?.nodes?.map((p) => p.oid);
        const remoteDescription = commitNode?.message;

        const { reviewDecision } = pr;
        const statusCheckRollup = commitNode?.statusCheckRollup;

        const isMergeable = pr.mergeable === 'MERGEABLE';
        const isReviewApproved = !reviewDecision || reviewDecision === 'APPROVED';
        const isStatusChecksOk = !statusCheckRollup || statusCheckRollup.state === 'SUCCESS';

        const submittable = isMergeable && isReviewApproved && isStatusChecksOk;

        return {
            id: pr.id,
            number: pr.number,
            displayLabel: `PR #${pr.number}`,
            providerName: 'GitHub',
            status: stateMap[pr.state] || 'NEW',
            submittable,
            url: pr.url,
            unresolvedComments,
            currentRevision,
            remoteParents,
            remoteDescription,
            remoteBaseRevision: pr.baseRefOid ?? undefined,
            remoteBaseRefName: pr.baseRefName ?? undefined,
        };
    }

    private resolvePrOwnerRepo(info?: { url?: string }): { owner: string; repo: string } | undefined {
        if (info?.url) {
            const match = /^https?:\/\/.+\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(info.url);
            if (match) {
                return { owner: match[1], repo: match[2] };
            }
        }
        if (this.owner && this.repo) {
            return { owner: this.owner, repo: this.repo };
        }
        return undefined;
    }

    public async fetchUploadedRevisionDetails(info: CodeForgeChangeInfo): Promise<UploadedRevisionDetails | undefined> {
        if (info.files !== undefined) {
            return { files: info.files, remoteDescription: info.remoteDescription };
        }
        if (!info.currentRevision || info.number <= 0) {
            return undefined;
        }
        const target = this.resolvePrOwnerRepo(info);
        if (!target) {
            return undefined;
        }
        if (info.id) {
            this.prOwnerRepoByKey.set(info.id, target);
        }
        this.prOwnerRepoByKey.set(String(info.number), target);

        const githubHost = this.githubHost;
        const credential = await this.getSessionCredential(githubHost);
        if (!credential || this.githubHost !== githubHost) {
            return undefined;
        }

        const apiUrl = this.getGraphqlApiUrl(githubHost);
        const restBaseUrl = this.getRestApiBaseUrl(apiUrl);
        const scopeId = this.getScopeId(githubHost);
        const cacheKey = `${githubHost ?? ''}:${target.owner}/${target.repo}#${info.number}@${info.currentRevision}:${info.remoteBaseRevision ?? ''}`;

        return this.uploadedDetailsCache.getOrFetch(cacheKey, async () => {
            const files: Record<string, UploadedRevisionFile> = {};
            for (let page = 1; page <= 10; page++) {
                const endpoint = `${restBaseUrl}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls/${info.number}/files?per_page=100&page=${page}`;
                const response = await this.githubFetch(endpoint, credential, {
                    method: 'GET',
                    headers: {
                        Accept: 'application/vnd.github+json',
                        'X-GitHub-Api-Version': '2022-11-28',
                    },
                });
                if (response.status === 401) {
                    await this.clearInvalidCredential(credential, scopeId);
                    throw new Error('GitHub PR files request failed: 401 Unauthorized');
                }
                if (response.status === 404) {
                    return page === 1 ? undefined : { files, remoteDescription: info.remoteDescription };
                }
                if (!response.ok) {
                    throw new Error(`GitHub PR files request failed with status ${response.status}`);
                }

                const rawJson: unknown = await response.json();
                const parsed = z.array(GitHubPullRequestFileSchema).safeParse(rawJson);
                if (!parsed.success) {
                    throw new Error(`Failed to parse GitHub PR files response: ${parsed.error.message}`);
                }

                for (const item of parsed.data) {
                    const mappedStatus = GITHUB_STATUS_MAP[item.status] ?? 'M';
                    files[item.filename] = {
                        status: mappedStatus,
                        newSha: item.status === 'removed' ? undefined : (item.sha ?? undefined),
                        ...(item.previous_filename ? { oldPath: item.previous_filename } : {}),
                    };
                }

                if (parsed.data.length < 100) {
                    break;
                }
            }

            return {
                files,
                remoteDescription: info.remoteDescription,
            };
        });
    }

    public async getUploadedFileContent(request: UploadedFileRequest): Promise<Uint8Array | undefined> {
        const cachedInfo = Array.from(this.cache.values()).find(
            (entry) =>
                entry.id === request.changeId ||
                (request.changeNumber !== undefined && entry.number === request.changeNumber),
        );
        const mappedTarget =
            this.prOwnerRepoByKey.get(request.changeId) ??
            (request.changeNumber !== undefined && request.changeNumber > 0
                ? this.prOwnerRepoByKey.get(String(request.changeNumber))
                : undefined);
        const target = cachedInfo ? this.resolvePrOwnerRepo(cachedInfo) : (mappedTarget ?? this.resolvePrOwnerRepo());
        if (!target) {
            return undefined;
        }
        const githubHost = this.githubHost;
        const credential = await this.getSessionCredential(githubHost);
        if (!credential || this.githubHost !== githubHost) {
            return undefined;
        }

        const cleanPath = request.filePath.replace(/^\/+/, '');
        const apiUrl = this.getGraphqlApiUrl(githubHost);
        const restBaseUrl = this.getRestApiBaseUrl(apiUrl);
        const scopeId = this.getScopeId(githubHost);
        const cacheKey = `${githubHost ?? ''}:${target.owner}/${target.repo}:${request.revisionId}:${cleanPath}:${request.blobSha ?? ''}`;

        return this.uploadedBlobCache.getOrFetch(cacheKey, async () => {
            if (request.blobSha && /^[0-9a-fA-F]{4,64}$/.test(request.blobSha)) {
                const blobUrl = `${restBaseUrl}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/git/blobs/${request.blobSha}`;
                const blobResp = await this.githubFetch(blobUrl, credential, {
                    method: 'GET',
                    headers: {
                        Accept: 'application/vnd.github+json',
                        'X-GitHub-Api-Version': '2022-11-28',
                    },
                });
                if (blobResp.status === 401) {
                    await this.clearInvalidCredential(credential, scopeId);
                    throw new Error('GitHub git blob request failed: 401 Unauthorized');
                }
                if (blobResp.ok) {
                    const rawBlob: unknown = await blobResp.json();
                    const parsedBlob = GitHubBlobResponseSchema.safeParse(rawBlob);
                    if (
                        parsedBlob.success &&
                        parsedBlob.data.encoding === 'base64' &&
                        parsedBlob.data.content !== undefined
                    ) {
                        return decodeBase64ToUint8Array(parsedBlob.data.content);
                    }
                } else if (blobResp.status !== 404) {
                    throw new Error(`GitHub git blob request failed with status ${blobResp.status}`);
                }
            }

            const encodedPath = cleanPath.split('/').filter(Boolean).map(encodeURIComponent).join('/');
            const contentsUrl = `${restBaseUrl}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(request.revisionId)}`;
            const contentsResp = await this.githubFetch(contentsUrl, credential, {
                method: 'GET',
                headers: {
                    Accept: 'application/vnd.github.raw+json',
                    'X-GitHub-Api-Version': '2022-11-28',
                },
            });
            if (contentsResp.status === 401) {
                await this.clearInvalidCredential(credential, scopeId);
                throw new Error('GitHub file content request failed: 401 Unauthorized');
            }
            if (contentsResp.status === 404) {
                return undefined;
            }
            if (!contentsResp.ok) {
                throw new Error(`GitHub file content request failed with status ${contentsResp.status}`);
            }
            return new Uint8Array(await contentsResp.arrayBuffer());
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
        const { owner, repo, githubHost } = this;
        if (stack.length <= 1 || !owner || !repo) {
            return;
        }

        const credential = await this.getSessionCredential(githubHost);
        if (!credential || this.githubHost !== githubHost || this.owner !== owner || this.repo !== repo) {
            return;
        }

        const apiUrl = this.getGraphqlApiUrl(githubHost);
        const { defaultBranch } = await this.fetchRepositoryMetadata(apiUrl, credential);
        const existingPrs = await this.fetchExistingPrs(apiUrl, credential, stack);

        // Map bookmark names to their new positions in the stack
        const bookmarkIndexMap = new Map<string, number>();
        for (let i = 0; i < stack.length; i++) {
            bookmarkIndexMap.set(stack[i].bookmark, i);
        }

        for (let i = 0; i < stack.length; i++) {
            const node = stack[i];
            const existingPr = existingPrs.get(node.bookmark);
            if (!existingPr) {
                continue;
            }

            const baseIndex = bookmarkIndexMap.get(existingPr.baseRefName);
            // If the PR's baseRefName is a bookmark in the stack placed AFTER this commit (baseIndex > i),
            // this PR's base is about to become its descendant when branches are pushed.
            // Retarget it immediately to defaultBranch to prevent GitHub from auto-closing it upon push.
            if (baseIndex !== undefined && baseIndex > i) {
                this.outputChannel?.info(
                    `[GitHubProvider] Preemptively retargeting PR #${existingPr.number} (${node.bookmark}) from ${existingPr.baseRefName} to ${defaultBranch} before push to avoid forge auto-closure`,
                );
                try {
                    await this.retargetPullRequest(apiUrl, credential, existingPr.id, defaultBranch);
                } catch (err: unknown) {
                    const msg = err instanceof Error ? err.message : String(err);
                    this.outputChannel?.warn(
                        `[GitHubProvider] Failed to preemptively retarget PR #${existingPr.number} (${node.bookmark}): ${msg}`,
                    );
                }
            }
        }
    }

    public async syncStackedChanges(stack: StackCommitNode[]): Promise<StackSyncResult> {
        const result: StackSyncResult = { created: [], retargeted: [], unchanged: [] };
        const { owner, repo, githubHost } = this;
        if (stack.length === 0 || !owner || !repo) {
            return result;
        }

        const credential = await this.getSessionCredential(githubHost);
        if (!credential || this.githubHost !== githubHost || this.owner !== owner || this.repo !== repo) {
            return result;
        }

        const apiUrl = this.getGraphqlApiUrl(githubHost);
        const { repositoryId, defaultBranch } = await this.fetchRepositoryMetadata(apiUrl, credential);
        const existingPrs = await this.fetchExistingPrs(apiUrl, credential, stack);

        const orderedPrNumbers: number[] = [];
        // Process each commit in the stack
        for (let i = 0; i < stack.length; i++) {
            const node = stack[i];
            const expectedBase = i === 0 ? defaultBranch : stack[i - 1].bookmark;
            const existingPr = existingPrs.get(node.bookmark);

            try {
                if (existingPr) {
                    if (existingPr.baseRefName !== expectedBase) {
                        await this.retargetPullRequest(apiUrl, credential, existingPr.id, expectedBase);
                        orderedPrNumbers.push(existingPr.number);
                        result.retargeted.push({
                            changeId: node.changeId,
                            prNumber: existingPr.number,
                            url: existingPr.url,
                            oldBase: existingPr.baseRefName,
                            newBase: expectedBase,
                        });
                        continue;
                    }
                    orderedPrNumbers.push(existingPr.number);
                    result.unchanged.push({
                        changeId: node.changeId,
                        prNumber: existingPr.number,
                    });
                    continue;
                }

                const lines = node.description.trim().split('\n');
                const title = lines[0]?.trim() || `Commit ${node.changeId.slice(0, 8)}`;
                const body = lines.slice(1).join('\n').trim();

                const createdPr = await this.createPullRequest(
                    apiUrl,
                    credential,
                    repositoryId,
                    expectedBase,
                    node.bookmark,
                    title,
                    body,
                );
                if (createdPr) {
                    orderedPrNumbers.push(createdPr.number);
                    result.created.push({
                        changeId: node.changeId,
                        prNumber: createdPr.number,
                        url: createdPr.url,
                        base: expectedBase,
                        head: node.bookmark,
                    });
                } else {
                    this.outputChannel?.warn(
                        `[GitHubProvider] Failed to create pull request for ${node.bookmark}: createPullRequest returned empty response.`,
                    );
                }
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                this.outputChannel?.warn(`[GitHubProvider] Failed to sync PR for ${node.bookmark}: ${msg}`);
            }
        }

        // Only register native stack if the entire stack succeeded without gaps or failures
        if (orderedPrNumbers.length > 1 && orderedPrNumbers.length === stack.length) {
            await this.registerNativeStack(apiUrl, credential, orderedPrNumbers);
        }

        return result;
    }

    private async clearInvalidCredential(
        credential: AuthCredential,
        providerId: string = this.authScopeId,
    ): Promise<void> {
        this.outputChannel?.error(
            `[GitHubProvider] Request failed with 401 Unauthorized using token. Stored token may be invalid or expired.`,
        );
        await this.authManager.clearInvalidCredential({
            providerId,
            credential,
        });
    }

    /**
     * Whether the repo is a fork, so PRs may live in its parent. Cached per owner/repo; on failure returns
     * true (without caching) so fork PRs are never missed. A 401 clears the token and rejects instead.
     */
    private isForkRepo(
        apiUrl: string,
        credential: AuthCredential,
        owner: string,
        repo: string,
        scopeId: string = this.authScopeId,
    ): Promise<boolean> {
        const key = `${apiUrl} ${owner}/${repo}`;
        if (this.forkCheck?.key !== key) {
            const entry = {
                key,
                isFork: this.fetchIsFork(apiUrl, credential, owner, repo, scopeId).catch((err: unknown) => {
                    if (this.forkCheck === entry) {
                        this.forkCheck = undefined;
                    }
                    if (err instanceof GitHubUnauthorizedError) {
                        throw err;
                    }
                    const msg = err instanceof Error ? err.message : String(err);
                    this.outputChannel?.warn(
                        `[GitHubProvider] Fork check failed, querying the parent repo too: ${msg}`,
                    );
                    return true;
                }),
            };
            this.forkCheck = entry;
        }
        return this.forkCheck.isFork;
    }

    private async fetchIsFork(
        apiUrl: string,
        credential: AuthCredential,
        owner: string,
        repo: string,
        scopeId: string = this.authScopeId,
    ): Promise<boolean> {
        const response = await this.githubFetch(apiUrl, credential, {
            method: 'POST',
            body: JSON.stringify({
                query: 'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { isFork } }',
                variables: { owner, name: repo },
            }),
        });
        if (response.status === 401) {
            await this.clearInvalidCredential(credential, scopeId);
            throw new GitHubUnauthorizedError('Fork check failed: 401 Unauthorized');
        }
        if (!response.ok) {
            throw new Error(`Fork check failed with status: ${response.statusText}`);
        }
        const parsed = GitHubForkCheckSchema.safeParse(await response.json());
        if (!parsed.success) {
            throw new Error(`Failed to parse fork check: ${parsed.error.message}`);
        }
        if (parsed.data.errors && parsed.data.errors.length > 0) {
            throw new Error(`GraphQL errors: ${JSON.stringify(parsed.data.errors)}`);
        }
        const isFork = parsed.data.data?.repository?.isFork;
        if (isFork === undefined) {
            throw new Error('Repository not found');
        }
        return isFork;
    }

    private async fetchRepositoryMetadata(
        apiUrl: string,
        credential: AuthCredential,
    ): Promise<{ repositoryId: string; defaultBranch: string }> {
        const repoQuery = `
        query($owner: String!, $name: String!) {
            repository(owner: $owner, name: $name) {
                id
                defaultBranchRef {
                    name
                }
            }
        }
        `;
        const repoResp = await this.githubFetch(apiUrl, credential, {
            method: 'POST',
            body: JSON.stringify({
                query: repoQuery,
                variables: { owner: this.owner, name: this.repo },
            }),
        });
        if (!repoResp.ok) {
            throw new Error(`Failed to query repository metadata: ${repoResp.statusText}`);
        }
        const rawJson = (await repoResp.json()) as unknown;
        const parsed = GitHubRepoMetadataSchema.safeParse(rawJson);
        if (!parsed.success) {
            throw new Error(`Failed to parse repository metadata: ${parsed.error.message}`);
        }
        const repoJson = parsed.data;
        if (repoJson.errors && repoJson.errors.length > 0) {
            throw new Error(`GraphQL errors: ${JSON.stringify(repoJson.errors)}`);
        }
        const repositoryId = repoJson.data?.repository?.id;
        if (!repositoryId) {
            throw new Error('Repository ID not found on GitHub.');
        }
        const defaultBranch = repoJson.data?.repository?.defaultBranchRef?.name || 'main';
        return { repositoryId, defaultBranch };
    }

    private async fetchExistingPrs(
        apiUrl: string,
        credential: AuthCredential,
        stack: StackCommitNode[],
    ): Promise<Map<string, GitHubStackedPrNode>> {
        const aliasQueries = stack
            .map(
                (node, i) =>
                    `pr_${i}: pullRequests(first: 10, headRefName: ${JSON.stringify(node.bookmark)}, states: [OPEN], orderBy: { field: CREATED_AT, direction: DESC }) { nodes { id number url baseRefName headRefName headRepository { owner { login } } } }`,
            )
            .join('\n');
        const prsQuery = `
        query($owner: String!, $name: String!) {
            repository(owner: $owner, name: $name) {
                ${aliasQueries}
            }
        }
        `;
        const prsResp = await this.githubFetch(apiUrl, credential, {
            method: 'POST',
            body: JSON.stringify({
                query: prsQuery,
                variables: { owner: this.owner, name: this.repo },
            }),
        });
        if (!prsResp.ok) {
            throw new Error(`Failed to query existing pull requests: ${prsResp.statusText}`);
        }
        const rawJson = (await prsResp.json()) as unknown;
        const parsed = GitHubStackedPrsResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
            throw new Error(`Failed to parse existing PRs response: ${parsed.error.message}`);
        }
        const prsJson = parsed.data;
        if (prsJson.errors && prsJson.errors.length > 0) {
            throw new Error(`GraphQL errors: ${JSON.stringify(prsJson.errors)}`);
        }

        const existingPrs = new Map<string, GitHubStackedPrNode>();
        const repositoryData = prsJson.data?.repository;
        if (repositoryData) {
            for (let i = 0; i < stack.length; i++) {
                const prList = repositoryData[`pr_${i}`]?.nodes;
                if (prList && prList.length > 0) {
                    const validPr = prList.find((p) => {
                        if (!p) {
                            return false;
                        }
                        const headOwner = p.headRepository?.owner?.login;
                        if (headOwner && this.allowedOwners.size > 0) {
                            return this.allowedOwners.has(headOwner.toLowerCase());
                        }
                        return true;
                    });
                    if (validPr) {
                        existingPrs.set(stack[i].bookmark, validPr);
                    }
                }
            }
        }
        return existingPrs;
    }

    private async retargetPullRequest(
        apiUrl: string,
        credential: AuthCredential,
        pullRequestId: string,
        baseRefName: string,
    ): Promise<void> {
        const updateMutation = `
        mutation($input: UpdatePullRequestInput!) {
            updatePullRequest(input: $input) {
                pullRequest {
                    id
                    number
                    url
                    baseRefName
                }
            }
        }
        `;
        const updateResp = await this.githubFetch(apiUrl, credential, {
            method: 'POST',
            body: JSON.stringify({
                query: updateMutation,
                variables: {
                    input: {
                        pullRequestId,
                        baseRefName,
                    },
                },
            }),
        });
        if (!updateResp.ok) {
            throw new Error(`Failed to update PR base: ${updateResp.statusText}`);
        }
        const rawJson = (await updateResp.json()) as unknown;
        const parsed = GitHubUpdatePrResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
            throw new Error(`Failed to parse update PR response: ${parsed.error.message}`);
        }
        const updateJson = parsed.data;
        if (updateJson.errors && updateJson.errors.length > 0) {
            throw new Error(`GraphQL errors: ${JSON.stringify(updateJson.errors)}`);
        }
    }

    private async createPullRequest(
        apiUrl: string,
        credential: AuthCredential,
        repositoryId: string,
        baseRefName: string,
        headRefName: string,
        title: string,
        body: string,
    ): Promise<GitHubStackedPrNode | undefined> {
        const createMutation = `
        mutation($input: CreatePullRequestInput!) {
            createPullRequest(input: $input) {
                pullRequest {
                    id
                    number
                    url
                    baseRefName
                    headRefName
                }
            }
        }
        `;
        const createResp = await this.githubFetch(apiUrl, credential, {
            method: 'POST',
            body: JSON.stringify({
                query: createMutation,
                variables: {
                    input: {
                        repositoryId,
                        baseRefName,
                        headRefName,
                        title,
                        body,
                    },
                },
            }),
        });
        if (!createResp.ok) {
            throw new Error(`Failed to create PR: ${createResp.statusText}`);
        }
        const rawJson = (await createResp.json()) as unknown;
        const parsed = GitHubCreatePrResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
            throw new Error(`Failed to parse create PR response: ${parsed.error.message}`);
        }
        const createJson = parsed.data;
        if (createJson.errors && createJson.errors.length > 0) {
            throw new Error(`GraphQL errors: ${JSON.stringify(createJson.errors)}`);
        }
        return createJson.data?.createPullRequest?.pullRequest ?? undefined;
    }

    private getGraphqlApiUrl(hostUrl: string | undefined = this.githubHost): string {
        const customApiUrl = typeof process !== 'undefined' ? process.env?.JJ_VIEW_GITHUB_API_URL?.trim() : undefined;
        if (customApiUrl) {
            return customApiUrl;
        }
        if (!hostUrl) {
            return 'https://api.github.com/graphql';
        }
        try {
            const parsed = new URL(hostUrl);
            const hostname = parsed.hostname.toLowerCase();
            if (hostname === 'github.com') {
                return 'https://api.github.com/graphql';
            }
            if (isGheCloudHostname(hostname)) {
                return `${parsed.protocol}//api.${parsed.host}/graphql`;
            }
            if (/^api\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com$/i.test(hostname)) {
                return `${parsed.protocol}//${parsed.host}/graphql`;
            }
            const cleanPath = parsed.pathname.replace(/\/+$/, '');
            return `${parsed.origin}${cleanPath}/api/graphql`;
        } catch {
            return 'https://api.github.com/graphql';
        }
    }

    private getRestApiBaseUrl(gqlUrl: string): string {
        const customRestUrl =
            typeof process !== 'undefined' ? process.env?.JJ_VIEW_GITHUB_REST_API_URL?.trim() : undefined;
        if (customRestUrl) {
            return customRestUrl.replace(/\/+$/, '');
        }
        try {
            const parsed = new URL(gqlUrl);
            const hostname = parsed.hostname.toLowerCase();
            if (hostname === 'api.github.com') {
                return 'https://api.github.com';
            }
            if (hostname.endsWith('.ghe.com')) {
                return `${parsed.protocol}//${parsed.host}`;
            }
            const cleanPath = parsed.pathname.replace(/\/+$/, '');
            if (cleanPath.endsWith('/api/graphql')) {
                return `${parsed.origin}${cleanPath.slice(0, -'/api/graphql'.length)}/api/v3`;
            }
            if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') {
                return `${parsed.protocol}//${parsed.host}`;
            }
            return `${parsed.origin}/api/v3`;
        } catch {
            // Fall back to default GitHub REST API
        }
        return 'https://api.github.com';
    }

    private async findExistingStack(
        restBaseUrl: string,
        credential: AuthCredential,
        pullRequestNumbers: number[],
    ): Promise<{ number: number; prNumbers: number[] } | undefined> {
        if (!this.owner || !this.repo) {
            return undefined;
        }

        for (const prNum of pullRequestNumbers) {
            const endpoint = `${restBaseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/stacks?pull_request=${prNum}`;
            try {
                const response = await this.githubFetch(endpoint, credential, {
                    method: 'GET',
                    headers: {
                        Accept: 'application/vnd.github+json',
                        'X-GitHub-Api-Version': '2022-11-28',
                    },
                });
                if (!response.ok) {
                    continue;
                }
                const rawJson = (await response.json()) as unknown;
                const list = Array.isArray(rawJson) ? rawJson : [rawJson];
                for (const item of list) {
                    const parsed = GitHubStackRecordSchema.safeParse(item);
                    if (!parsed.success) {
                        continue;
                    }
                    const record = parsed.data;
                    const stackNumber = record.number ?? record.stack_number;
                    if (typeof stackNumber !== 'number') {
                        continue;
                    }
                    const prNumbers: number[] = [];
                    for (const p of record.pull_requests || []) {
                        if (typeof p === 'number') {
                            prNumbers.push(p);
                        } else if (typeof p.number === 'number') {
                            prNumbers.push(p.number);
                        }
                    }
                    return { number: stackNumber, prNumbers };
                }
            } catch {
                // Continue checking next PR
            }
        }
        return undefined;
    }

    private async registerNativeStack(
        apiUrl: string,
        credential: AuthCredential,
        pullRequestNumbers: number[],
    ): Promise<void> {
        if (!this.owner || !this.repo || pullRequestNumbers.length <= 1) {
            return;
        }

        const restBaseUrl = this.getRestApiBaseUrl(apiUrl);
        const endpoint = `${restBaseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/stacks`;

        try {
            const response = await this.githubFetch(endpoint, credential, {
                method: 'POST',
                headers: {
                    Accept: 'application/vnd.github+json',
                    'X-GitHub-Api-Version': '2022-11-28',
                },
                body: JSON.stringify({
                    pull_requests: pullRequestNumbers,
                }),
            });

            if (response.status === 201 || response.ok) {
                this.outputChannel?.info(
                    `[GitHubProvider] Successfully registered native GitHub stack for PRs: ${pullRequestNumbers.join(', ')}`,
                );
                return;
            }

            // 422 indicates that one or more pull requests are already part of an existing stack.
            // In that case, look up the existing stack and append the new PR(s) to it via /stacks/{stack_number}/add.
            if (response.status === 422) {
                const existingStack = await this.findExistingStack(restBaseUrl, credential, pullRequestNumbers);
                if (existingStack) {
                    const existingSet = new Set(existingStack.prNumbers);
                    const toAdd = pullRequestNumbers.filter((num) => !existingSet.has(num));

                    if (toAdd.length === 0) {
                        this.outputChannel?.debug(
                            `[GitHubProvider] All PRs [${pullRequestNumbers.join(', ')}] already belong to stack #${existingStack.number}`,
                        );
                        return;
                    }

                    const addEndpoint = `${restBaseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/stacks/${existingStack.number}/add`;
                    const addResp = await this.githubFetch(addEndpoint, credential, {
                        method: 'POST',
                        headers: {
                            Accept: 'application/vnd.github+json',
                            'X-GitHub-Api-Version': '2022-11-28',
                        },
                        body: JSON.stringify({
                            pull_requests: toAdd,
                        }),
                    });

                    if (addResp.status === 200 || addResp.status === 201 || addResp.ok) {
                        this.outputChannel?.info(
                            `[GitHubProvider] Successfully added PRs [${toAdd.join(', ')}] to native GitHub stack #${existingStack.number}`,
                        );
                        return;
                    }

                    this.outputChannel?.debug(
                        `[GitHubProvider] Failed to add PRs to stack #${existingStack.number} (status ${addResp.status}): ${addResp.statusText}`,
                    );
                    return;
                }
            }

            this.outputChannel?.debug(
                `[GitHubProvider] Native stack registration returned status ${response.status}: ${response.statusText}`,
            );
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            this.outputChannel?.debug(`[GitHubProvider] Optional native stack registration skipped: ${msg}`);
        }
    }

    /**
     * Fetches comment threads from GitHub for a given pull request node ID.
     * Note: This GraphQL query is limited to retrieving the first 100 review threads
     * and the first 100 comments per thread. It does not perform cursor-based pagination.
     */
    public async getCommentThreads(changeId: string, signal?: AbortSignal): Promise<CodeForgeCommentThread[]> {
        const githubHost = this.githubHost;
        const credential = await this.getSessionCredential(githubHost);
        if (!credential || this.githubHost !== githubHost) {
            return [];
        }

        const query = `
        query($id: ID!) {
            node(id: $id) {
                ... on PullRequest {
                    reviewThreads(first: 100) {
                        nodes {
                            id
                            isResolved
                            path
                            line
                            comments(first: 100) {
                                nodes {
                                    id
                                    body
                                    createdAt
                                    author {
                                        login
                                        avatarUrl
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        `;

        const apiUrl = this.getGraphqlApiUrl(githubHost);
        const response = await this.githubFetch(apiUrl, credential, {
            method: 'POST',
            body: JSON.stringify({
                query,
                variables: { id: changeId },
            }),
            signal,
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch comments: ${response.statusText}`);
        }

        const json = (await response.json()) as GitHubCommentsNodeResponseGql;
        if (json.errors) {
            throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
        }

        const prNode = json.data?.node;
        if (!prNode) {
            return [];
        }

        const threads: CodeForgeCommentThread[] = [];
        const rawThreads = prNode.reviewThreads?.nodes || [];
        for (const rawThread of rawThreads) {
            if (!rawThread) {
                continue;
            }
            const comments: CodeForgeComment[] = [];
            const rawComments = rawThread.comments?.nodes || [];
            for (const c of rawComments) {
                if (!c) {
                    continue;
                }
                comments.push({
                    id: c.id,
                    author: {
                        name: c.author?.login || t('Unknown'),
                        username: c.author?.login,
                        avatarUrl: c.author?.avatarUrl,
                    },
                    body: c.body,
                    createdAt: c.createdAt,
                });
            }

            threads.push({
                id: rawThread.id,
                filePath: rawThread.path,
                line: rawThread.line || undefined,
                isResolved: rawThread.isResolved,
                comments,
            });
        }

        return threads;
    }

    public async replyToCommentThread(
        _changeId: string,
        thread: CodeForgeCommentThread,
        body: string,
        resolved?: boolean,
    ): Promise<CodeForgeComment> {
        const githubHost = this.githubHost;
        const credential = await this.getSessionCredential(githubHost);
        if (!credential || this.githubHost !== githubHost) {
            throw new Error(t('Not authenticated'));
        }

        const query =
            resolved !== undefined
                ? `
            mutation($threadId: ID!, $body: String!) {
                addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $threadId, body: $body}) {
                    comment {
                        id
                        body
                        createdAt
                        author {
                            login
                            avatarUrl
                        }
                    }
                }
                resolve: ${resolved ? 'resolveReviewThread' : 'unresolveReviewThread'}(input: {threadId: $threadId}) {
                    thread {
                        id
                        isResolved
                    }
                }
            }
            `
                : `
            mutation($threadId: ID!, $body: String!) {
                addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $threadId, body: $body}) {
                    comment {
                        id
                        body
                        createdAt
                        author {
                            login
                            avatarUrl
                        }
                    }
                }
            }
            `;

        const apiUrl = this.getGraphqlApiUrl(githubHost);
        const response = await this.githubFetch(apiUrl, credential, {
            method: 'POST',
            body: JSON.stringify({
                query,
                variables: { threadId: thread.id, body },
            }),
        });

        if (!response.ok) {
            throw new Error(t('Failed to post reply: {0}', response.statusText));
        }

        const json = (await response.json()) as GitHubReplyResponseGql;
        if (json.errors) {
            throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
        }

        const comment = json.data?.addPullRequestReviewThreadReply?.comment;
        if (!comment) {
            throw new Error(t('Failed to create reply: No comment returned'));
        }

        return {
            id: comment.id,
            author: {
                name: comment.author?.login || t('Unknown'),
                username: comment.author?.login,
                avatarUrl: comment.author?.avatarUrl,
            },
            body: comment.body,
            createdAt: comment.createdAt,
        };
    }

    public async resolveCommentThread(
        _changeId: string,
        thread: CodeForgeCommentThread,
        resolved: boolean,
    ): Promise<void> {
        const githubHost = this.githubHost;
        const credential = await this.getSessionCredential(githubHost);
        if (!credential || this.githubHost !== githubHost) {
            throw new Error(t('Not authenticated'));
        }

        const query = resolved
            ? `mutation($threadId: ID!) {
                resolveReviewThread(input: {threadId: $threadId}) {
                    thread {
                        id
                        isResolved
                    }
                }
            }`
            : `mutation($threadId: ID!) {
                unresolveReviewThread(input: {threadId: $threadId}) {
                    thread {
                        id
                        isResolved
                    }
                }
            }`;

        const apiUrl = this.getGraphqlApiUrl(githubHost);
        const response = await this.githubFetch(apiUrl, credential, {
            method: 'POST',
            body: JSON.stringify({
                query,
                variables: { threadId: thread.id },
            }),
        });

        if (!response.ok) {
            throw new Error(t('Failed to toggle resolve: {0}', response.statusText));
        }

        const json = await response.json();
        const errors = (json as { errors?: unknown[] }).errors;
        if (errors) {
            throw new Error(`GraphQL errors: ${JSON.stringify(errors)}`);
        }
    }

    public clearCache(): void {
        this.cache.clear();
        this.contentSyncCache.clear();
        this.prOwnerRepoByKey.clear();
        void this.uploadedDetailsCache.clear();
        void this.uploadedBlobCache.clear();
        this.forkCheck = undefined;
        this._onDidUpdate.fire();
    }

    public activate(): void {
        this.outputChannel?.info('[GitHubProvider] Activated');
    }

    public deactivate(): void {
        this.outputChannel?.info('[GitHubProvider] Deactivated');
    }

    public dispose(): void {
        this._onDidUpdate.dispose();
    }

    private async getSessionCredential(
        hostUrl: string | undefined = this.githubHost,
    ): Promise<AuthCredential | undefined> {
        if (!this.isEnterpriseHost(hostUrl)) {
            return this.authManager.getSessionCredential(this.id, {
                scopes: ['repo'],
                envTokenKey: 'JJ_VIEW_GITHUB_TOKEN',
                secretTokenKey: 'github_token',
                promptMessage: t('GitHub authentication is required to fetch PR status.'),
                signInLabel: t('Sign In (OAuth)'),
                prompt: true,
                alternativeChoice: {
                    label: t('Enter PAT'),
                    execute: () => this.promptForPat(hostUrl),
                },
            });
        }

        const scopeId = this.getScopeId(hostUrl);
        const hostKey = this.getHostKey(hostUrl) ?? '';
        const oauthMatches = this.isEnterpriseOAuthHostMatch(hostUrl);
        return this.authManager.getSessionCredential(scopeId, {
            scopes: ['repo'],
            envTokenKey: this.getEnvTokenKey(hostUrl),
            secretTokenKey: this.getSecretTokenKey(hostUrl),
            promptMessage: t('GitHub Enterprise authentication is required to fetch PR status for {0}.', hostKey),
            signInLabel: t('Sign In (OAuth)'),
            prompt: true,
            oauthProviderId: 'github-enterprise',
            disableOAuth: !oauthMatches,
            displayName: this.displayName,
            alternativeChoice: {
                label: t('Enter PAT'),
                execute: () => this.promptForPat(hostUrl),
            },
        });
    }

    public async promptForPat(hostUrl: string | undefined = this.githubHost): Promise<AuthResult> {
        if (!this.isEnterpriseHost(hostUrl)) {
            return this.authManager.promptForPat({
                providerId: this.id,
                displayName: this.displayName,
                secretTokenKey: 'github_token',
                prompt: t("Enter your GitHub Personal Access Token (PAT). Requires 'repo' scope."),
                placeHolder: 'ghp_...',
                clearCache: () => this.clearCache(),
            });
        }

        const hostKey = this.getHostKey(hostUrl) ?? '';
        return this.authManager.promptForPat({
            providerId: this.getScopeId(hostUrl),
            displayName: this.displayName,
            secretTokenKey: this.getSecretTokenKey(hostUrl),
            prompt: t(
                "Enter your GitHub Enterprise Personal Access Token (PAT) for {0}. Requires 'repo' scope.",
                hostKey,
            ),
            placeHolder: 'ghp_...',
            clearCache: () => this.clearCache(),
        });
    }

    public async hasAuth(): Promise<boolean> {
        const envTokenKey = this.getEnvTokenKey();
        if (typeof process !== 'undefined' && process.env?.[envTokenKey]) {
            return true;
        }
        const secretTokenKey = this.getSecretTokenKey();
        this.authManager.registerSecretKey?.(secretTokenKey);
        try {
            if (await this.authManager.secrets.has(secretTokenKey)) {
                return true;
            }
        } catch {}

        if (!this.isEnterpriseHost()) {
            return this.authManager.hasOAuthSession(this.id, ['repo']);
        }
        if (!this.isEnterpriseOAuthHostMatch()) {
            return false;
        }
        return this.authManager.hasOAuthSession(this.authScopeId, ['repo'], {
            oauthProviderId: 'github-enterprise',
        });
    }

    public async getAuthManageItems(): Promise<AuthManageItem[]> {
        if (!this.isEnterpriseHost()) {
            return this.authManager.getAuthManageItems(this.id, {
                displayName: this.displayName,
                scopes: ['repo'],
                envTokenKey: 'JJ_VIEW_GITHUB_TOKEN',
                secretTokenKey: 'github_token',
                hasAuth: () => this.hasAuth(),
                clearCache: () => this.clearCache(),
                promptForPat: () => this.promptForPat(),
            });
        }

        const currentHost = this.githubHost;
        const oauthMatches = this.isEnterpriseOAuthHostMatch(currentHost);
        const items = await this.authManager.getAuthManageItems(this.getScopeId(currentHost), {
            displayName: this.displayName,
            scopes: ['repo'],
            envTokenKey: this.getEnvTokenKey(currentHost),
            secretTokenKey: this.getSecretTokenKey(currentHost),
            hasAuth: () => this.hasAuth(),
            clearCache: () => this.clearCache(),
            promptForPat: () => this.promptForPat(currentHost),
            oauthProviderId: 'github-enterprise',
            disableOAuth: !oauthMatches,
        });

        if (this.host.auth.supportsOAuth !== false && !oauthMatches) {
            const hostKey = this.getHostKey() ?? '';
            return [
                {
                    label: `$(gear) ${t('Configure GitHub Enterprise OAuth URI')}`,
                    description: t(
                        "Set VS Code's github-enterprise.uri to {0} to enable OAuth",
                        this.githubHost ?? hostKey,
                    ),
                    execute: async () => {
                        await this.host.nav.openSettings('github-enterprise.uri');
                    },
                },
                ...items,
            ];
        }

        return items;
    }
}
