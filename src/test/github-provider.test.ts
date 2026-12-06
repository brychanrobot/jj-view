/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as vscode from 'vscode';
import type { AuthCredential, AuthResult, CodeForgeAuthManager } from '../core/code-forge-auth';
import type { AuthManageItem, ChangeStatusRequest, StackCommitNode } from '../core/code-forge-provider';
import { CodeForgeRegistry } from '../core/code-forge-registry';
import { CodeForgeService } from '../core/code-forge-service';
import { computeUnuploadedComparison } from '../core/commands/compare-with-uploaded';
import { GitHubProvider } from '../core/github-provider';
import type { HostSecrets } from '../core/host/host-environment';
import type { JjRepository } from '../core/jj-repository';
import { JjService, NO_OP_LOGGER } from '../core/jj-service';
import type { CodeForgeChangeInfo } from '../core/jj-types';
import { FakeHostEnvironment } from './fake-host-environment';
import { FakeGitHubServer } from './helpers/fake-github-server';
import { TestRepo } from './test-repo';
import {
    accessPrivate,
    createMock,
    createMockLogOutputChannel,
    exposePrivate,
    FakeConfigStore,
    setPrivate,
} from './test-utils';

const fakeConfigStore = new FakeConfigStore();

// Mock VS Code
vi.mock('vscode', () => ({
    workspace: {
        getConfiguration: () => fakeConfigStore.toWorkspaceConfiguration(),
        onDidChangeConfiguration: vi.fn(),
    },
    window: {
        showWarningMessage: vi.fn(),
        showInputBox: vi.fn(),
        showErrorMessage: vi.fn(),
        showInformationMessage: vi.fn(),
    },
    authentication: {
        getSession: vi.fn(),
    },
    Disposable: class {
        static from = vi.fn();
        dispose() {}
    },
    EventEmitter: class {
        event = vi.fn();
        fire = vi.fn();
        dispose = vi.fn();
    },
}));

/** Wraps a fetch mock for batch queries so the fork check, which precedes them, gets its own answer. */
function withForkCheck(batchMock: (url: string, init?: { body?: string }) => Promise<unknown>, isFork: boolean) {
    return vi.fn().mockImplementation(async (url: string, init?: { body?: string }) => {
        const query = (JSON.parse(init?.body ?? '{}') as { query?: string }).query ?? '';
        if (query.includes('isFork') && !query.includes('pullRequests')) {
            return { ok: true, status: 200, json: async () => ({ data: { repository: { isFork } } }) };
        }
        return batchMock(url, init);
    });
}

describe('GitHubProvider', () => {
    let provider: GitHubProvider;
    let host: FakeHostEnvironment;
    let mockOutputChannel: vscode.LogOutputChannel;
    let mockAuthManager: CodeForgeAuthManager;
    let originalEnv: string | undefined;
    let originalFetch: typeof global.fetch;

    beforeEach(() => {
        originalEnv = process.env.JJ_VIEW_GITHUB_TOKEN;
        originalFetch = global.fetch;
        mockOutputChannel = createMockLogOutputChannel({ appendLine: vi.fn() });
        mockAuthManager = createMock<CodeForgeAuthManager>({
            isAuthSkipped: vi.fn().mockReturnValue(false),
            hasPromptedThisSession: vi.fn().mockReturnValue(false),
            markPromptedThisSession: vi.fn(),
            setAuthSkipped: vi.fn(),
            setProviderUnavailable: vi.fn(),
            registerProvider: vi.fn(),
            registerSecretKey: vi.fn(),
            getSessionCredential: vi.fn().mockResolvedValue({ kind: 'bearer', token: 'test-token' }),
            clearInvalidCredential: vi.fn().mockResolvedValue(undefined),
            hasOAuthSession: vi.fn().mockResolvedValue(false),
            performOAuthSignIn: vi.fn(),
            getAuthManageItems: vi.fn(),
            promptForPat: vi.fn(),
            secrets: createMock<HostSecrets>({
                get: vi.fn(),
                has: vi.fn().mockResolvedValue(false),
                store: vi.fn(),
                delete: vi.fn(),
            }),
        });
        host = new FakeHostEnvironment();
        provider = new GitHubProvider(mockAuthManager, mockOutputChannel, host);
        vi.mocked(vscode.window.showWarningMessage).mockReset();
    });

    afterEach(() => {
        process.env.JJ_VIEW_GITHUB_TOKEN = originalEnv;
        global.fetch = originalFetch;
    });

    test('parseGitHubUrl correctly parses standard and dotted repo URLs', () => {
        const priv = exposePrivate<{
            parseGitHubUrl(
                url: string,
                configuredHost?: string,
            ): { host: string; owner: string; repo: string } | undefined;
        }>(provider);
        const parseUrl = priv.parseGitHubUrl.bind(provider);

        expect(parseUrl('https://github.com/owner/repo.git')).toEqual({
            host: 'https://github.com',
            owner: 'owner',
            repo: 'repo',
        });
        expect(parseUrl('git@github.com:owner/repo.git')).toEqual({
            host: 'https://github.com',
            owner: 'owner',
            repo: 'repo',
        });
        expect(parseUrl('https://github.com/owner/repo')).toEqual({
            host: 'https://github.com',
            owner: 'owner',
            repo: 'repo',
        });
        expect(parseUrl('https://github.com/owner/my.repo.git')).toEqual({
            host: 'https://github.com',
            owner: 'owner',
            repo: 'my.repo',
        });
        expect(parseUrl('https://github.com/owner/my.repo')).toEqual({
            host: 'https://github.com',
            owner: 'owner',
            repo: 'my.repo',
        });
        // Trailing slash should not bleed into the repo name
        expect(parseUrl('https://github.com/owner/repo/')).toEqual({
            host: 'https://github.com',
            owner: 'owner',
            repo: 'repo',
        });
        expect(parseUrl('invalid-url')).toBeUndefined();
    });

    test('detect cleans up old state first', async () => {
        // Set initial state
        setPrivate(provider, 'owner', 'old-owner');
        setPrivate(provider, 'repo', 'old-repo');

        const remotes = [{ name: 'origin', url: 'https://github.com/new-owner/new-repo.git' }];
        const result = await provider.detect('/root', remotes);

        expect(result).toBe(true);
        expect(accessPrivate(provider, 'owner')).toBe('new-owner');
        expect(accessPrivate(provider, 'repo')).toBe('new-repo');

        // Now run detect with invalid remote, it should clean up state
        const invalidRemotes = [{ name: 'origin', url: 'https://notgithub.com/some/repo.git' }];
        const result2 = await provider.detect('/root', invalidRemotes);

        expect(result2).toBe(false);
        expect(accessPrivate(provider, 'owner')).toBeUndefined();
        expect(accessPrivate(provider, 'repo')).toBeUndefined();
    });

    test('detect prioritizes upstream remote over origin', async () => {
        const remotes = [
            { name: 'origin', url: 'https://github.com/fork-owner/fork-repo.git' },
            { name: 'upstream', url: 'https://github.com/mainline-owner/mainline-repo.git' },
        ];
        const result = await provider.detect('/root', remotes);

        expect(result).toBe(true);
        expect(accessPrivate(provider, 'owner')).toBe('mainline-owner');
        expect(accessPrivate(provider, 'repo')).toBe('mainline-repo');
    });

    test('detect clears cache on owner/repo change, but preserves it if unchanged', async () => {
        const cache = accessPrivate<Map<string, unknown>>(provider, 'cache');
        cache.set('some-key', { status: 'NEW' });

        // Run detect with same repository
        setPrivate(provider, 'owner', 'my-owner');
        setPrivate(provider, 'repo', 'my-repo');
        const remotes = [{ name: 'origin', url: 'https://github.com/my-owner/my-repo.git' }];
        const result1 = await provider.detect('/root', remotes);

        expect(result1).toBe(true);
        expect(cache.has('some-key')).toBe(true); // preserved

        // Run detect with different repository
        const newRemotes = [{ name: 'origin', url: 'https://github.com/new-owner/new-repo.git' }];
        const result2 = await provider.detect('/root', newRemotes);

        expect(result2).toBe(true);
        expect(cache.has('some-key')).toBe(false); // cleared
    });

    test('parseGitHubPr calculates submittable correctly based on mergeable, reviewDecision, and statusCheckRollup', () => {
        interface MockGitHubPr {
            id: string;
            number: number;
            state: string;
            mergeable: string;
            reviewDecision?: string | null;
            url: string;
            commits?: {
                nodes?: {
                    commit?: {
                        oid: string;
                        message: string;
                        statusCheckRollup?: {
                            state: string;
                        } | null;
                    };
                }[];
            };
        }
        const priv = exposePrivate<{
            parseGitHubPr(pr: MockGitHubPr): { submittable: boolean } | undefined;
        }>(provider);
        const parsePr = priv.parseGitHubPr.bind(provider);

        // Scenario 1: Mergeable, approved, status checks success
        expect(
            parsePr({
                id: 'pr-1',
                number: 1,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                reviewDecision: 'APPROVED',
                url: 'url-1',
                commits: {
                    nodes: [
                        {
                            commit: {
                                oid: 'sha-1',
                                message: 'msg',
                                statusCheckRollup: { state: 'SUCCESS' },
                            },
                        },
                    ],
                },
            })?.submittable,
        ).toBe(true);

        // Scenario 2: Mergeable, null review, null status checks
        expect(
            parsePr({
                id: 'pr-2',
                number: 2,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'url-2',
                commits: {
                    nodes: [
                        {
                            commit: {
                                oid: 'sha-2',
                                message: 'msg',
                            },
                        },
                    ],
                },
            })?.submittable,
        ).toBe(true);

        // Scenario 3: Conflicting, approved, status checks success
        expect(
            parsePr({
                id: 'pr-3',
                number: 3,
                state: 'OPEN',
                mergeable: 'CONFLICTING',
                reviewDecision: 'APPROVED',
                url: 'url-3',
                commits: {
                    nodes: [
                        {
                            commit: {
                                oid: 'sha-3',
                                message: 'msg',
                                statusCheckRollup: { state: 'SUCCESS' },
                            },
                        },
                    ],
                },
            })?.submittable,
        ).toBe(false);

        // Scenario 4: Mergeable, review required, status checks success
        expect(
            parsePr({
                id: 'pr-4',
                number: 4,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                reviewDecision: 'REVIEW_REQUIRED',
                url: 'url-4',
                commits: {
                    nodes: [
                        {
                            commit: {
                                oid: 'sha-4',
                                message: 'msg',
                                statusCheckRollup: { state: 'SUCCESS' },
                            },
                        },
                    ],
                },
            })?.submittable,
        ).toBe(false);

        // Scenario 5: Mergeable, approved, status checks failure
        expect(
            parsePr({
                id: 'pr-5',
                number: 5,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                reviewDecision: 'APPROVED',
                url: 'url-5',
                commits: {
                    nodes: [
                        {
                            commit: {
                                oid: 'sha-5',
                                message: 'msg',
                                statusCheckRollup: { state: 'FAILURE' },
                            },
                        },
                    ],
                },
            })?.submittable,
        ).toBe(false);
    });

    test('fetchStatuses chunks requests using BATCH_SIZE of 20', async () => {
        setPrivate(provider, 'owner', 'my-owner');
        setPrivate(provider, 'repo', 'my-repo');

        const fetchBatchSpy = vi
            .spyOn(
                exposePrivate<{
                    fetchBatchFromNetwork(bookmarkNames: string[]): Promise<Map<string, unknown>>;
                }>(provider),
                'fetchBatchFromNetwork',
            )
            .mockImplementation(async (bookmarkNames: string[]) => {
                const results = new Map<string, unknown>();
                for (const name of bookmarkNames) {
                    results.set(name, {
                        id: `id-${name}`,
                        number: 1,
                        displayLabel: 'PR #1',
                        providerName: 'GitHub',
                        status: 'NEW',
                        submittable: true,
                        url: 'url',
                        currentRevision: 'sha',
                    });
                }
                return results;
            });

        const changes: ChangeStatusRequest[] = [];
        for (let i = 1; i <= 45; i++) {
            changes.push({
                commitId: `sha-${i}`,
                bookmarks: [`bm-${i}`],
            });
        }

        const testRepo = new TestRepo();

        testRepo.init();
        const jj = new JjService(testRepo.path, {
            info: () => {},
            warn: () => {},
            error: () => {},
            debug: () => {},
        });
        const result = await provider.fetchStatuses(changes, jj);
        expect(result).toBe(true);

        expect(fetchBatchSpy).toHaveBeenCalledTimes(3);
        expect(fetchBatchSpy.mock.calls[0][0].length).toBe(20);
        expect(fetchBatchSpy.mock.calls[1][0].length).toBe(20);
        expect(fetchBatchSpy.mock.calls[2][0].length).toBe(5);
    });

    test('fetchStatuses preserves cache on transient fetchBatchFromNetwork error', async () => {
        setPrivate(provider, 'owner', 'my-owner');
        setPrivate(provider, 'repo', 'my-repo');

        // Populate cache
        const cache = accessPrivate<Map<string, unknown>>(provider, 'cache');
        cache.set('bm-1', {
            id: 'id-1',
            number: 1,
            displayLabel: 'PR #1',
            providerName: 'GitHub',
            status: 'NEW',
            submittable: true,
            url: 'url',
            currentRevision: 'sha-1',
        });

        // Mock fetchBatchFromNetwork to throw
        vi.spyOn(
            exposePrivate<{
                fetchBatchFromNetwork(bookmarkNames: string[]): Promise<Map<string, unknown>>;
            }>(provider),
            'fetchBatchFromNetwork',
        ).mockRejectedValue(new Error('Transient network error'));

        const changes: ChangeStatusRequest[] = [
            {
                commitId: 'sha-1',
                bookmarks: ['bm-1'],
            },
        ];

        const testRepo = new TestRepo();

        testRepo.init();
        const jj = new JjService(testRepo.path, {
            info: () => {},
            warn: () => {},
            error: () => {},
            debug: () => {},
        });
        const result = await provider.fetchStatuses(changes, jj);
        expect(result).toBe(false); // No cache changes were registered

        // Verify cache was preserved (not deleted)
        expect(cache.get('bm-1')).toBeDefined();
        const cachedEntry = cache.get('bm-1') as { status: string } | undefined;
        expect(cachedEntry?.status).toBe('NEW');
    });

    test('getSessionCredential delegates to authManager.getSessionCredential', async () => {
        vi.mocked(mockAuthManager.getSessionCredential).mockResolvedValue({ kind: 'secret', key: 'github_token' });
        const getSession = exposePrivate<{ getSessionCredential(): Promise<AuthCredential | undefined> }>(
            provider,
        ).getSessionCredential.bind(provider);
        const credential = await getSession();
        expect(credential).toEqual({ kind: 'secret', key: 'github_token' });
        expect(mockAuthManager.getSessionCredential).toHaveBeenCalledWith('github', {
            scopes: ['repo'],
            envTokenKey: 'JJ_VIEW_GITHUB_TOKEN',
            secretTokenKey: 'github_token',
            promptMessage: 'GitHub authentication is required to fetch PR status.',
            signInLabel: 'Sign In (OAuth)',
            prompt: true,
            alternativeChoice: expect.any(Object),
        });
    });

    test('hasAuth returns true if environment variable JJ_VIEW_GITHUB_TOKEN is set', async () => {
        process.env.JJ_VIEW_GITHUB_TOKEN = 'test-token';
        const hasAuth = await provider.hasAuth();
        expect(hasAuth).toBe(true);
    });

    test('hasAuth returns true if stored token is found, false otherwise', async () => {
        delete process.env.JJ_VIEW_GITHUB_TOKEN;
        vi.mocked(mockAuthManager.secrets.has).mockResolvedValue(true);
        let hasAuth = await provider.hasAuth();
        expect(hasAuth).toBe(true);
        expect(mockAuthManager.secrets.has).toHaveBeenCalledWith('github_token');
        expect(mockAuthManager.secrets.get).not.toHaveBeenCalled();

        vi.mocked(mockAuthManager.secrets.has).mockResolvedValue(false);
        vi.mocked(mockAuthManager.hasOAuthSession).mockResolvedValue(true);
        hasAuth = await provider.hasAuth();
        expect(hasAuth).toBe(true);
        expect(mockAuthManager.hasOAuthSession).toHaveBeenCalledWith('github', ['repo']);

        vi.mocked(mockAuthManager.hasOAuthSession).mockResolvedValue(false);
        hasAuth = await provider.hasAuth();
        expect(hasAuth).toBe(false);
    });

    test('getAuthManageItems delegates to authManager.getAuthManageItems', async () => {
        const expectedItems = [{ label: 'test-item', execute: vi.fn() }] as AuthManageItem[];
        vi.mocked(mockAuthManager.getAuthManageItems).mockResolvedValue(expectedItems);

        const items = await provider.getAuthManageItems();
        expect(items).toBe(expectedItems);
        expect(mockAuthManager.getAuthManageItems).toHaveBeenCalledWith(
            'github',
            expect.objectContaining({
                displayName: 'GitHub',
                scopes: ['repo'],
                envTokenKey: 'JJ_VIEW_GITHUB_TOKEN',
                secretTokenKey: 'github_token',
                hasAuth: expect.any(Function),
                clearCache: expect.any(Function),
                promptForPat: expect.any(Function),
            }),
        );
    });

    test('promptForPat delegates to authManager.promptForPat', async () => {
        const expectedResult = { status: 'success', credential: { kind: 'secret', key: 'github_token' } } as const;
        vi.mocked(mockAuthManager.promptForPat).mockResolvedValue(expectedResult);

        const result = await provider.promptForPat();
        expect(result).toBe(expectedResult);
        expect(mockAuthManager.promptForPat).toHaveBeenCalledWith(
            expect.objectContaining({
                providerId: 'github',
                displayName: 'GitHub',
                secretTokenKey: 'github_token',
                prompt: "Enter your GitHub Personal Access Token (PAT). Requires 'repo' scope.",
                placeHolder: 'ghp_...',
                clearCache: expect.any(Function),
            }),
        );
    });

    test('fetchBatchFromNetwork handles parent repository for forks', async () => {
        setPrivate(provider, 'owner', 'fork-owner');
        setPrivate(provider, 'repo', 'fork-repo');

        const batchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                data: {
                    repository: {
                        parent: {
                            pr_0: {
                                nodes: [
                                    {
                                        id: 'parent-pr-id',
                                        number: 42,
                                        state: 'OPEN',
                                        mergeable: 'MERGEABLE',
                                        url: 'https://github.com/parent-owner/parent-repo/pull/42',
                                        commits: {
                                            nodes: [
                                                {
                                                    commit: {
                                                        oid: 'sha-parent',
                                                        message: 'msg',
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                ],
                            },
                        },
                        pr_0: {
                            nodes: [],
                        },
                    },
                },
            }),
        });
        global.fetch = withForkCheck(batchMock, true);

        const fetchBatch = exposePrivate<{
            fetchBatchFromNetwork(
                bookmarkNames: string[],
                bookmarkToCommitId: Map<string, string>,
            ): Promise<Map<string, CodeForgeChangeInfo>>;
        }>(provider).fetchBatchFromNetwork.bind(provider);

        const results = await fetchBatch(['my-feature-branch'], new Map([['my-feature-branch', 'sha-parent']]));
        expect(results.size).toBe(1);
        const pr = results.get('my-feature-branch');
        expect(pr).toBeDefined();
        expect(pr?.id).toBe('parent-pr-id');
        expect(pr?.number).toBe(42);
        expect(pr?.url).toBe('https://github.com/parent-owner/parent-repo/pull/42');

        expect(batchMock).toHaveBeenCalledTimes(1);
        const requestBody = JSON.parse(batchMock.mock.calls[0][1]?.body as string);
        expect(requestBody.query).toContain('parent {');
    });

    test('fetchBatchFromNetwork prefers OPEN PR over CLOSED/ABANDONED PR on the same bookmark', async () => {
        setPrivate(provider, 'owner', 'my-owner');
        setPrivate(provider, 'repo', 'my-repo');
        const allowedOwners = accessPrivate<Set<string>>(provider, 'allowedOwners');
        allowedOwners.clear();
        allowedOwners.add('my-owner');

        const origFetch = global.fetch;
        try {
            const batchMock = vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({
                    data: {
                        repository: {
                            pr_0: {
                                nodes: [
                                    {
                                        id: 'pr-closed-id',
                                        number: 3,
                                        state: 'CLOSED',
                                        mergeable: 'UNKNOWN',
                                        url: 'https://github.com/my-owner/my-repo/pull/3',
                                        headRefName: 'push-feature',
                                        headRepository: {
                                            owner: { login: 'my-owner' },
                                        },
                                    },
                                    {
                                        id: 'pr-open-id',
                                        number: 4,
                                        state: 'OPEN',
                                        mergeable: 'MERGEABLE',
                                        url: 'https://github.com/my-owner/my-repo/pull/4',
                                        headRefName: 'push-feature',
                                        headRepository: {
                                            owner: { login: 'my-owner' },
                                        },
                                    },
                                ],
                            },
                        },
                    },
                }),
            });
            global.fetch = withForkCheck(batchMock, false);

            const fetchBatch = exposePrivate<{
                fetchBatchFromNetwork(
                    bookmarkNames: string[],
                    bookmarkToCommitId: Map<string, string>,
                ): Promise<Map<string, CodeForgeChangeInfo>>;
            }>(provider).fetchBatchFromNetwork.bind(provider);

            const results = await fetchBatch(['push-feature'], new Map([['push-feature', 'sha-1']]));
            expect(results.size).toBe(1);
            const pr = results.get('push-feature');
            expect(pr).toBeDefined();
            expect(pr?.id).toBe('pr-open-id');
            expect(pr?.number).toBe(4);
            expect(pr?.status).toBe('NEW');
            expect(pr?.displayLabel).toBe('PR #4');

            const requestBody = JSON.parse(batchMock.mock.calls[0][1]?.body as string);
            expect(requestBody.query).toContain('orderBy: { field: CREATED_AT, direction: DESC }');
        } finally {
            global.fetch = origFetch;
        }
    });

    test('fetchStatuses matches closed/merged PRs even if local commit ID differs', async () => {
        setPrivate(provider, 'owner', 'my-owner');
        setPrivate(provider, 'repo', 'my-repo');
        const allowedOwners = accessPrivate<Set<string>>(provider, 'allowedOwners');
        allowedOwners.clear();
        allowedOwners.add('my-owner');

        vi.spyOn(
            exposePrivate<{
                fetchBatchFromNetwork(
                    bookmarkNames: string[],
                    bookmarkToCommitId: Map<string, string>,
                ): Promise<Map<string, CodeForgeChangeInfo>>;
            }>(provider),
            'fetchBatchFromNetwork',
        ).mockResolvedValue(
            new Map([
                [
                    'my-feature-merged',
                    {
                        id: 'pr-1',
                        number: 1,
                        displayLabel: 'PR #1',
                        providerName: 'GitHub',
                        status: 'MERGED',
                        submittable: true,
                        url: 'url-1',
                        unresolvedComments: 0,
                        currentRevision: 'sha-merged',
                    },
                ],
            ]),
        );

        const cache = accessPrivate<Map<string, CodeForgeChangeInfo>>(provider, 'cache');

        const changes: ChangeStatusRequest[] = [{ commitId: 'sha-local-differs', bookmarks: ['my-feature-merged'] }];
        const testRepo = new TestRepo();

        testRepo.init();
        const jj = new JjService(testRepo.path, {
            info: () => {},
            warn: () => {},
            error: () => {},
            debug: () => {},
        });
        await provider.fetchStatuses(changes, jj);

        // my-feature-merged SHOULD be cached even though local commit ID doesn't match
        expect(cache.get('my-feature-merged')).toBeDefined();
        expect(
            provider.getCachedChangeInfo(undefined, undefined, ['my-feature-merged'], 'sha-local-differs')
                ?.contentSynced,
        ).toBe(false);
    });

    describe('Comments API', () => {
        let server: FakeGitHubServer;
        let originalApiUrl: string | undefined;

        beforeEach(async () => {
            server = new FakeGitHubServer();
            await server.start();
            originalApiUrl = process.env.JJ_VIEW_GITHUB_API_URL;
            process.env.JJ_VIEW_GITHUB_API_URL = server.url;
            setPrivate(provider, 'owner', 'test-owner');
            setPrivate(provider, 'repo', 'test-repo');
        });

        afterEach(async () => {
            await server.stop();
            if (originalApiUrl === undefined) {
                delete process.env.JJ_VIEW_GITHUB_API_URL;
            } else {
                process.env.JJ_VIEW_GITHUB_API_URL = originalApiUrl;
            }
        });

        test('getCommentThreads fetches threads from GitHub', async () => {
            server.registerReviewThreads('pr_node_id_123', [
                {
                    id: 'thread-1',
                    isResolved: false,
                    path: 'file.txt',
                    line: 10,
                    comments: [
                        {
                            id: 'c-1',
                            body: 'Nice change!',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: { login: 'reviewer-user' },
                        },
                    ],
                },
            ]);

            const threads = await provider.getCommentThreads('pr_node_id_123');
            expect(threads).toHaveLength(1);
            expect(threads[0].id).toBe('thread-1');
            expect(threads[0].filePath).toBe('file.txt');
            expect(threads[0].line).toBe(10);
            expect(threads[0].isResolved).toBe(false);
            expect(threads[0].comments[0].body).toBe('Nice change!');
        });

        test('getCommentThreads handles threads with no comments', async () => {
            server.registerReviewThreads('pr_node_id_123', [
                {
                    id: 'thread-empty-comments',
                    isResolved: false,
                    path: 'file.txt',
                    line: 5,
                    comments: [],
                },
            ]);

            const threads = await provider.getCommentThreads('pr_node_id_123');

            expect(threads).toEqual([
                {
                    id: 'thread-empty-comments',
                    isResolved: false,
                    filePath: 'file.txt',
                    line: 5,
                    comments: [],
                },
            ]);
        });

        test('getCommentThreads defaults author name to "Unknown" when author/login is missing', async () => {
            const rawThreads: unknown = [
                {
                    id: 'thread-null-author',
                    isResolved: false,
                    path: 'file.txt',
                    line: 7,
                    comments: [
                        {
                            id: 'c-null-author',
                            body: 'Comment with null author',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: null,
                        },
                    ],
                },
                {
                    id: 'thread-missing-login',
                    isResolved: false,
                    path: 'file2.txt',
                    line: 8,
                    comments: [
                        {
                            id: 'c-missing-login',
                            body: 'Comment with missing login',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: {
                                login: undefined,
                            },
                        },
                    ],
                },
            ];
            server.registerReviewThreads(
                'pr_node_id_123',
                rawThreads as import('./helpers/fake-github-server').FakeReviewThread[],
            );

            const threads = await provider.getCommentThreads('pr_node_id_123');

            expect(threads).toEqual([
                {
                    id: 'thread-null-author',
                    isResolved: false,
                    filePath: 'file.txt',
                    line: 7,
                    comments: [
                        {
                            id: 'c-null-author',
                            body: 'Comment with null author',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: {
                                name: 'Unknown',
                                username: undefined,
                                avatarUrl: undefined,
                            },
                        },
                    ],
                },
                {
                    id: 'thread-missing-login',
                    isResolved: false,
                    filePath: 'file2.txt',
                    line: 8,
                    comments: [
                        {
                            id: 'c-missing-login',
                            body: 'Comment with missing login',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: {
                                name: 'Unknown',
                                username: undefined,
                                avatarUrl: undefined,
                            },
                        },
                    ],
                },
            ]);
        });

        test('getCommentThreads omits line when null and handles empty path', async () => {
            server.registerReviewThreads('pr_node_id_123', [
                {
                    id: 'thread-null-line',
                    isResolved: false,
                    path: 'file.txt',
                    line: null,
                    comments: [
                        {
                            id: 'c-null-line',
                            body: 'Comment with null line',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: {
                                login: 'reviewer2',
                            },
                        },
                    ],
                },
                {
                    id: 'thread-empty-path',
                    isResolved: true,
                    path: '',
                    line: 12,
                    comments: [
                        {
                            id: 'c-empty-path',
                            body: 'Comment with empty path',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: {
                                login: 'reviewer3',
                            },
                        },
                    ],
                },
            ]);

            const threads = await provider.getCommentThreads('pr_node_id_123');

            expect(threads).toEqual([
                {
                    id: 'thread-null-line',
                    isResolved: false,
                    filePath: 'file.txt',
                    line: undefined,
                    comments: [
                        {
                            id: 'c-null-line',
                            body: 'Comment with null line',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: {
                                name: 'reviewer2',
                                username: 'reviewer2',
                                avatarUrl: undefined,
                            },
                        },
                    ],
                },
                {
                    id: 'thread-empty-path',
                    isResolved: true,
                    filePath: '',
                    line: 12,
                    comments: [
                        {
                            id: 'c-empty-path',
                            body: 'Comment with empty path',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: {
                                name: 'reviewer3',
                                username: 'reviewer3',
                                avatarUrl: undefined,
                            },
                        },
                    ],
                },
            ]);
        });

        test('replyToCommentThread posts a reply', async () => {
            server.registerReviewThreads('pr_node_id_123', [
                {
                    id: 'thread-1',
                    isResolved: false,
                    path: 'file.txt',
                    line: 10,
                    comments: [
                        {
                            id: 'c-1',
                            body: 'Nice change!',
                            createdAt: '2026-06-30T12:00:00Z',
                            author: { login: 'reviewer-user' },
                        },
                    ],
                },
            ]);

            const thread = { id: 'thread-1', isResolved: false, comments: [] };
            const reply = await provider.replyToCommentThread('pr_node_id_123', thread, 'Thanks!');
            expect(reply.body).toBe('Thanks!');
            expect(reply.author.name).toBe('replier-login');
        });

        test('resolveCommentThread resolves/unresolves a thread', async () => {
            server.registerReviewThreads('pr_node_id_123', [
                {
                    id: 'thread-1',
                    isResolved: false,
                    path: 'file.txt',
                    line: 10,
                    comments: [],
                },
            ]);

            const thread = { id: 'thread-1', isResolved: false, comments: [] };
            await provider.resolveCommentThread('pr_node_id_123', thread, true);
            let threads = await provider.getCommentThreads('pr_node_id_123');
            expect(threads[0].isResolved).toBe(true);

            await provider.resolveCommentThread('pr_node_id_123', thread, false);
            threads = await provider.getCommentThreads('pr_node_id_123');
            expect(threads[0].isResolved).toBe(false);
        });
    });

    describe('syncStackedChanges', () => {
        let server: FakeGitHubServer;
        let originalApiUrl: string | undefined;

        beforeEach(async () => {
            server = new FakeGitHubServer();
            await server.start();
            originalApiUrl = process.env.JJ_VIEW_GITHUB_API_URL;
            process.env.JJ_VIEW_GITHUB_API_URL = server.url;
            setPrivate(provider, 'owner', 'test-owner');
            setPrivate(provider, 'repo', 'test-repo');
        });

        afterEach(async () => {
            await server.stop();
            if (originalApiUrl === undefined) {
                delete process.env.JJ_VIEW_GITHUB_API_URL;
            } else {
                process.env.JJ_VIEW_GITHUB_API_URL = originalApiUrl;
            }
        });

        test('creates chained PRs when none exist', async () => {
            const stack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1\n\nBody 1', bookmark: 'bm-1' },
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2\n\nBody 2', bookmark: 'bm-2' },
                { commitId: 'c3', changeId: 'ch3', description: 'Commit 3\n\nBody 3', bookmark: 'bm-3' },
            ];

            const result = await provider.syncStackedChanges(stack);

            expect(result.created.length).toBe(3);
            expect(result.created[0]).toMatchObject({
                changeId: 'ch1',
                base: 'main',
                head: 'bm-1',
            });
            expect(result.created[1]).toMatchObject({
                changeId: 'ch2',
                base: 'bm-1',
                head: 'bm-2',
            });
            expect(result.created[2]).toMatchObject({
                changeId: 'ch3',
                base: 'bm-2',
                head: 'bm-3',
            });
            expect(result.retargeted.length).toBe(0);
            expect(result.unchanged.length).toBe(0);
            expect(server.createdPrs.length).toBe(3);
        });

        test('retargets PR base when intermediate commit is inserted or reordered', async () => {
            // Suppose bm-2 already had a PR targeting 'main'
            server.registerPR('bm-2', {
                id: 'pr_node_2',
                number: 102,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/102',
                baseRefName: 'main',
            });

            // Now the stack is: main <- bm-1 <- bm-2
            const stack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'bm-1' },
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2', bookmark: 'bm-2' },
            ];

            const result = await provider.syncStackedChanges(stack);

            expect(result.created.length).toBe(1);
            expect(result.created[0].head).toBe('bm-1');

            expect(result.retargeted.length).toBe(1);
            expect(result.retargeted[0]).toMatchObject({
                changeId: 'ch2',
                prNumber: 102,
                oldBase: 'main',
                newBase: 'bm-1',
            });
            expect(server.retargetedPrs.length).toBe(1);
            expect(server.retargetedPrs[0]).toEqual({
                pullRequestId: 'pr_node_2',
                baseRefName: 'bm-1',
            });
        });

        test('reports unchanged when PRs exist and have correct base', async () => {
            server.registerPR('bm-1', {
                id: 'pr_node_1',
                number: 101,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/101',
                baseRefName: 'main',
            });
            server.registerPR('bm-2', {
                id: 'pr_node_2',
                number: 102,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/102',
                baseRefName: 'bm-1',
            });

            const stack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'bm-1' },
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2', bookmark: 'bm-2' },
            ];

            const result = await provider.syncStackedChanges(stack);

            expect(result.created.length).toBe(0);
            expect(result.retargeted.length).toBe(0);
            expect(result.unchanged.length).toBe(2);
        });

        test('prepareStackedChanges retargets inverted PR to defaultBranch before push', async () => {
            // Suppose bm-a had PR 1 (base: main)
            server.registerPR('bm-a', {
                id: 'pr_node_1',
                number: 101,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/101',
                baseRefName: 'main',
            });
            // bm-b had PR 2 (base: bm-a)
            server.registerPR('bm-b', {
                id: 'pr_node_2',
                number: 102,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/102',
                baseRefName: 'bm-a',
            });

            // The stack has been reordered: bm-b is now before bm-a
            const reorderedStack: StackCommitNode[] = [
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2', bookmark: 'bm-b' },
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'bm-a' },
            ];

            await provider.prepareStackedChanges(reorderedStack);

            // PR 2 (bm-b) had base bm-a, which is now placed AFTER bm-b. It should be retargeted to 'main'.
            expect(server.retargetedPrs).toContainEqual({
                pullRequestId: 'pr_node_2',
                baseRefName: 'main',
            });
        });

        test('prepareStackedChanges ignores PRs whose base is not inverted', async () => {
            server.registerPR('bm-a', {
                id: 'pr_node_1',
                number: 101,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/101',
                baseRefName: 'main',
            });
            server.registerPR('bm-b', {
                id: 'pr_node_2',
                number: 102,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/102',
                baseRefName: 'bm-a',
            });

            // Normal topological order: bm-a is before bm-b
            const normalStack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'bm-a' },
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2', bookmark: 'bm-b' },
            ];

            await provider.prepareStackedChanges(normalStack);

            expect(server.retargetedPrs.length).toBe(0);
        });

        test('syncStackedChanges continues processing remaining commits even if one PR fails', async () => {
            // Stack with 2 commits, both unbookmarked previously, needing new PRs
            const stack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'fail-bm' },
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2', bookmark: 'success-bm' },
            ];

            // Simulate createPullRequest error for 'fail-bm'
            const origFetch = global.fetch;
            try {
                global.fetch = async (input, init) => {
                    const body = String(init?.body || '');
                    if (body.includes('createPullRequest') && body.includes('"headRefName":"fail-bm"')) {
                        return new Response(
                            JSON.stringify({
                                errors: [{ message: 'A pull request already exists for owner:fail-bm.' }],
                            }),
                            { status: 200, headers: { 'Content-Type': 'application/json' } },
                        );
                    }
                    return origFetch(input, init);
                };

                const result = await provider.syncStackedChanges(stack);

                // 'fail-bm' failed, but 'success-bm' was successfully created
                expect(result.created.length).toBe(1);
                expect(result.created[0].head).toBe('success-bm');
                // Native stack registration must be omitted if any PR failed
                expect(server.createdStacks).toHaveLength(0);
            } finally {
                global.fetch = origFetch;
            }
        });

        test('syncStackedChanges automatically registers native GitHub stack for multi-PR stacks', async () => {
            const stack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'bm-1' },
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2', bookmark: 'bm-2' },
            ];

            const result = await provider.syncStackedChanges(stack);

            expect(result.created.length).toBe(2);
            expect(server.createdStacks).toEqual([
                { pull_requests: [result.created[0].prNumber, result.created[1].prNumber] },
            ]);
        });

        test('syncStackedChanges gracefully skips native stack registration when API returns 404', async () => {
            server.stacksResponseStatus = 404;
            const stack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'bm-1' },
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2', bookmark: 'bm-2' },
            ];

            const result = await provider.syncStackedChanges(stack);

            expect(result.created.length).toBe(2);
            expect(server.createdStacks).toHaveLength(1);
        });

        test('syncStackedChanges appends new PR to existing native stack when 422 is returned', async () => {
            // Suppose PR 101 and 102 are already in stack #5 on GitHub
            server.stacks = [
                {
                    id: 5,
                    number: 5,
                    pull_requests: [{ number: 101 }, { number: 102 }],
                },
            ];
            server.stacksResponseStatus = 422;

            // Register existing PRs for bm-1 and bm-2
            server.registerPR('bm-1', {
                id: 'pr_node_101',
                number: 101,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/101',
                baseRefName: 'main',
            });
            server.registerPR('bm-2', {
                id: 'pr_node_102',
                number: 102,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/102',
                baseRefName: 'bm-1',
            });

            // Now we sync a stack with bm-1, bm-2, and new commit bm-3
            const stack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'bm-1' },
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2', bookmark: 'bm-2' },
                { commitId: 'c3', changeId: 'ch3', description: 'Commit 3', bookmark: 'bm-3' },
            ];

            const result = await provider.syncStackedChanges(stack);

            expect(result.created).toHaveLength(1);
            expect(result.created[0].head).toBe('bm-3');
            const newPrNumber = result.created[0].prNumber;

            // Verify that it looked up the stack and called POST /stacks/5/add with the new PR
            expect(server.addedToStacks).toEqual([
                {
                    stackNumber: 5,
                    pull_requests: [newPrNumber],
                },
            ]);
        });

        test('syncStackedChanges does not call add endpoint if all PRs already belong to existing stack on 422', async () => {
            server.stacks = [
                {
                    id: 5,
                    number: 5,
                    pull_requests: [{ number: 101 }, { number: 102 }],
                },
            ];
            server.stacksResponseStatus = 422;

            server.registerPR('bm-1', {
                id: 'pr_node_101',
                number: 101,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/101',
                baseRefName: 'main',
            });
            server.registerPR('bm-2', {
                id: 'pr_node_102',
                number: 102,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/owner/repo/pull/102',
                baseRefName: 'bm-1',
            });

            const stack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'bm-1' },
                { commitId: 'c2', changeId: 'ch2', description: 'Commit 2', bookmark: 'bm-2' },
            ];

            const result = await provider.syncStackedChanges(stack);

            expect(result.created).toHaveLength(0);
            expect(server.addedToStacks).toHaveLength(0);
        });

        test('single commit stack does not invoke native stack registration', async () => {
            const stack: StackCommitNode[] = [
                { commitId: 'c1', changeId: 'ch1', description: 'Commit 1', bookmark: 'bm-single' },
            ];

            const result = await provider.syncStackedChanges(stack);

            expect(result.created.length).toBe(1);
            expect(server.createdStacks).toHaveLength(0);
        });

        test('fetchStatuses with FakeGitHubServer prefers OPEN PR over older CLOSED PR on same bookmark', async () => {
            const allowedOwners = accessPrivate<Set<string>>(provider, 'allowedOwners');
            allowedOwners.clear();
            allowedOwners.add('test-owner');

            server.registerPR('feature-bm', {
                id: 'pr_node_3',
                number: 3,
                state: 'CLOSED',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/test-owner/test-repo/pull/3',
                headOwner: 'test-owner',
            });
            server.registerPR('feature-bm', {
                id: 'pr_node_4',
                number: 4,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/test-owner/test-repo/pull/4',
                headOwner: 'test-owner',
            });

            const testRepo = new TestRepo();
            testRepo.init();
            try {
                const jj = new JjService(testRepo.path, {
                    info: () => {},
                    warn: () => {},
                    error: () => {},
                    debug: () => {},
                });

                const changed = await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature-bm'] }], jj);

                expect(changed).toBe(true);
                const cached = provider.getCachedChangeInfo(undefined, undefined, ['feature-bm']);
                expect(cached).toBeDefined();
                expect(cached?.number).toBe(4);
                expect(cached?.displayLabel).toBe('PR #4');
                expect(cached?.status).toBe('NEW');
            } finally {
                testRepo.dispose();
            }
        });
    });

    describe('fork check', () => {
        let server: FakeGitHubServer;
        let originalApiUrl: string | undefined;
        let testRepo: TestRepo;
        let jj: JjService;

        const forkChecks = () => server.requests.filter((r) => r.body.includes('isFork')).length;
        const batchQueries = () =>
            server.requests
                .map((r) => (JSON.parse(r.body) as { query?: string }).query ?? '')
                .filter((q) => q.includes('pullRequests'));
        const pr = (number: number, headOwner: string) => ({
            id: `pr_node_${number}`,
            number,
            state: 'OPEN' as const,
            mergeable: 'MERGEABLE' as const,
            url: `https://github.com/mainline/repo/pull/${number}`,
            headOwner,
        });

        beforeEach(async () => {
            testRepo = new TestRepo();
            testRepo.init();
            jj = new JjService(testRepo.path, NO_OP_LOGGER);
            server = new FakeGitHubServer();
            await server.start();
            originalApiUrl = process.env.JJ_VIEW_GITHUB_API_URL;
            process.env.JJ_VIEW_GITHUB_API_URL = server.url;
            setPrivate(provider, 'owner', 'me');
            setPrivate(provider, 'repo', 'repo');
            accessPrivate<Set<string>>(provider, 'allowedOwners').add('me');
        });

        afterEach(async () => {
            await server.stop();
            await testRepo.dispose();
            if (originalApiUrl === undefined) {
                delete process.env.JJ_VIEW_GITHUB_API_URL;
            } else {
                process.env.JJ_VIEW_GITHUB_API_URL = originalApiUrl;
            }
        });

        test('omits the parent block for a repo that is not a fork', async () => {
            server.registerPR('feature', pr(1, 'me'));

            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

            expect(provider.getCachedChangeInfo(undefined, undefined, ['feature'])?.number).toBe(1);
            expect(batchQueries()).toHaveLength(1);
            expect(batchQueries()[0]).not.toContain('parent {');
        });

        test('finds PRs in the parent repo when the repo is a fork', async () => {
            server.isFork = true;
            server.registerParentPR('feature', pr(7, 'me'));

            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

            expect(provider.getCachedChangeInfo(undefined, undefined, ['feature'])?.number).toBe(7);
            expect(batchQueries()[0]).toContain('parent {');
        });

        test('still finds PRs in the fork itself when the repo is a fork', async () => {
            server.isFork = true;
            server.registerPR('feature', pr(3, 'me'));

            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

            expect(provider.getCachedChangeInfo(undefined, undefined, ['feature'])?.number).toBe(3);
        });

        test('does not resolve a parent PR when the repo is not a fork', async () => {
            server.registerParentPR('feature', pr(7, 'me'));

            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

            expect(provider.getCachedChangeInfo(undefined, undefined, ['feature'])).toBeUndefined();
        });

        test('checks once per repo, even across parallel batches and later refreshes', async () => {
            const bookmarks = Array.from({ length: 45 }, (_, i) => `bm-${i}`);

            await provider.fetchStatuses([{ commitId: 'c1', bookmarks }], jj);
            await provider.fetchStatuses([{ commitId: 'c1', bookmarks }], jj);

            expect(batchQueries()).toHaveLength(6);
            expect(forkChecks()).toBe(1);
        });

        test('checks again after the cache is cleared', async () => {
            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);
            provider.clearCache();
            server.isFork = true;
            server.registerParentPR('feature', pr(7, 'me'));

            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

            expect(forkChecks()).toBe(2);
            expect(batchQueries()[1]).toContain('parent {');
            expect(provider.getCachedChangeInfo(undefined, undefined, ['feature'])?.number).toBe(7);
        });

        test('checks again when detect() resolves a different repo', async () => {
            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

            await provider.detect('/ws', [{ name: 'origin', url: 'https://github.com/me/other-repo.git' }]);
            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

            expect(forkChecks()).toBe(2);
        });

        test('checks again when the API host changes', async () => {
            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);
            const other = new FakeGitHubServer();
            await other.start();
            try {
                process.env.JJ_VIEW_GITHUB_API_URL = other.url;

                await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

                expect(other.requests.filter((r) => r.body.includes('isFork'))).toHaveLength(1);
            } finally {
                await other.stop();
            }
        });

        test('sends the batch to the repo the fork check was for when detect() switches repos mid-check', async () => {
            const realFetch = global.fetch;
            let releaseCheck!: () => void;
            const checkGate = new Promise<void>((resolve) => {
                releaseCheck = resolve;
            });
            let checkSeen!: () => void;
            const checkStarted = new Promise<void>((resolve) => {
                checkSeen = resolve;
            });
            global.fetch = vi.fn().mockImplementation(async (url: string, init?: { body?: string }) => {
                const query = (JSON.parse(init?.body ?? '{}') as { query?: string }).query ?? '';
                if (query.includes('isFork')) {
                    checkSeen();
                    await checkGate;
                }
                return realFetch(url, init as RequestInit);
            });

            const fetching = provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);
            await checkStarted;
            await provider.detect('/ws', [{ name: 'origin', url: 'https://github.com/me/other-repo.git' }]);
            releaseCheck();
            await fetching;

            const batch = server.requests.map((r) => JSON.parse(r.body) as { query?: string; variables?: unknown });
            const batchVariables = batch.find((b) => b.query?.includes('pullRequests'))?.variables;
            expect(batchVariables).toEqual({ owner: 'me', name: 'repo' });
        });

        test('clears the token and sends no batch query when the fork check gets a 401', async () => {
            const realFetch = global.fetch;
            let unauthorized = true;
            const fetchMock = vi.fn().mockImplementation((url: string, init?: { body?: string }) => {
                const query = (JSON.parse(init?.body ?? '{}') as { query?: string }).query ?? '';
                if (unauthorized && query.includes('isFork')) {
                    return Promise.resolve(new Response('{}', { status: 401, statusText: 'Unauthorized' }));
                }
                return realFetch(url, init as RequestInit);
            });
            global.fetch = fetchMock;
            server.registerPR('feature', pr(1, 'me'));
            const bookmarks = ['feature', ...Array.from({ length: 44 }, (_, i) => `bm-${i}`)];

            const changed = await provider.fetchStatuses([{ commitId: 'c1', bookmarks }], jj);

            expect(changed).toBe(false);
            expect(batchQueries()).toHaveLength(0);
            expect(mockAuthManager.clearInvalidCredential).toHaveBeenCalledTimes(1);
            expect(mockAuthManager.clearInvalidCredential).toHaveBeenCalledWith({
                providerId: 'github',
                credential: { kind: 'bearer', token: 'test-token' },
            });

            // Once the token has been replaced the check runs again, and the batches go out.
            unauthorized = false;
            await provider.fetchStatuses([{ commitId: 'c1', bookmarks }], jj);

            const checkRequests = fetchMock.mock.calls.filter((call) => String(call[1]?.body).includes('isFork'));
            expect(checkRequests).toHaveLength(2);
            expect(provider.getCachedChangeInfo(undefined, undefined, ['feature'])?.number).toBe(1);
        });

        test('falls back to querying the parent, and retries the check, when the check fails', async () => {
            const realFetch = global.fetch;
            let failChecks = true;
            global.fetch = vi.fn().mockImplementation((url: string, init?: { body?: string }) => {
                const query = (JSON.parse(init?.body ?? '{}') as { query?: string }).query ?? '';
                if (failChecks && query.includes('isFork')) {
                    return Promise.reject(new Error('network down'));
                }
                return realFetch(url, init as RequestInit);
            });
            server.registerParentPR('feature', pr(7, 'me'));
            server.isFork = true;

            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);
            expect(provider.getCachedChangeInfo(undefined, undefined, ['feature'])?.number).toBe(7);
            expect(batchQueries()[0]).toContain('parent {');

            failChecks = false;
            server.isFork = false;
            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

            expect(batchQueries()[1]).not.toContain('parent {');
        });

        test('falls back to querying the parent when the check reports GraphQL errors', async () => {
            const realFetch = global.fetch;
            global.fetch = vi.fn().mockImplementation((url: string, init?: { body?: string }) => {
                const query = (JSON.parse(init?.body ?? '{}') as { query?: string }).query ?? '';
                if (query.includes('isFork')) {
                    return Promise.resolve(
                        new Response(JSON.stringify({ errors: [{ type: 'RATE_LIMIT' }] }), { status: 200 }),
                    );
                }
                return realFetch(url, init as RequestInit);
            });

            server.registerPR('feature', pr(1, 'me'));

            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['feature'] }], jj);

            // The server is not a fork here, so it answers `parent: null` and the repo's own PR is used.
            expect(batchQueries()[0]).toContain('parent {');
            expect(provider.getCachedChangeInfo(undefined, undefined, ['feature'])?.number).toBe(1);
        });

        test('resolves parent PRs for bookmark names containing braces', async () => {
            server.isFork = true;
            server.registerParentPR('a}b', pr(4, 'me'));
            server.registerParentPR('c{d', pr(5, 'me'));

            await provider.fetchStatuses([{ commitId: 'c1', bookmarks: ['plain', 'a}b', 'c{d'] }], jj);

            expect(provider.getCachedChangeInfo(undefined, undefined, ['a}b'])?.number).toBe(4);
            expect(provider.getCachedChangeInfo(undefined, undefined, ['c{d'])?.number).toBe(5);
        });
    });

    describe('Uploaded revision comparison & rebase-aware content sync', () => {
        let server: FakeGitHubServer;
        let testRepo: TestRepo;
        let jj: JjService;
        let originalApiUrl: string | undefined;

        beforeEach(async () => {
            testRepo = new TestRepo();
            testRepo.init();
            testRepo.addRemote('origin', 'https://github.com/test-owner/test-repo.git');
            jj = new JjService(testRepo.path, NO_OP_LOGGER);
            server = new FakeGitHubServer();
            await server.start();
            originalApiUrl = process.env.JJ_VIEW_GITHUB_API_URL;
            process.env.JJ_VIEW_GITHUB_API_URL = server.url;
            setPrivate(provider, 'owner', 'test-owner');
            setPrivate(provider, 'repo', 'test-repo');
        });

        afterEach(async () => {
            await server.stop();
            await testRepo.dispose();
            if (originalApiUrl === undefined) {
                delete process.env.JJ_VIEW_GITHUB_API_URL;
            } else {
                process.env.JJ_VIEW_GITHUB_API_URL = originalApiUrl;
            }
        });

        test('populates remoteBaseRevision and keeps contentSynced true after clean rebase via local git store', async () => {
            testRepo.new(['root()'], 'base 1');
            testRepo.writeFile('base.txt', 'v1\n');
            const base1Sha = testRepo.getCommitId('@');
            testRepo.bookmark('main', base1Sha);

            testRepo.new([base1Sha], 'Feat title\n\nFeat body');
            testRepo.writeFile('a.ts', 'export const a = 1;\n');
            const featOrig = testRepo.getChangeAndCommitId('@');
            const uploadedSha = featOrig.commitId;
            testRepo.bookmark('feat-bm', '@');

            testRepo.new([base1Sha], 'upstream advance');
            testRepo.writeFile('upstream.ts', 'export const upstream = true;\n');
            const base2Sha = testRepo.getCommitId('@');
            testRepo.bookmarkMove('main', base2Sha);

            testRepo.rebase({ revision: featOrig.changeId, destination: base2Sha });
            const [rebasedEntry] = await jj.getLog({ revision: featOrig.changeId, limit: 1, omitChanges: false });
            expect(rebasedEntry).toBeDefined();
            expect(rebasedEntry.commit_id).not.toBe(uploadedSha);

            server.registerPR('feat-bm', {
                id: 'PR_sync_1',
                number: 101,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/test-owner/test-repo/pull/101',
                baseRefName: 'main',
                baseRefOid: base1Sha,
                remoteParents: [base1Sha],
                currentRevision: uploadedSha,
                commitMessage: 'Feat title\n\nFeat body',
                headOwner: 'test-owner',
            });

            await provider.fetchStatuses(
                [
                    {
                        commitId: rebasedEntry.commit_id,
                        changeId: rebasedEntry.change_id,
                        description: rebasedEntry.description,
                        bookmarks: ['feat-bm'],
                        parents: rebasedEntry.parents,
                        changes: rebasedEntry.changes,
                    },
                ],
                jj,
            );

            const cached = provider.getCachedChangeInfo(
                rebasedEntry.change_id,
                rebasedEntry.description,
                ['feat-bm'],
                rebasedEntry.commit_id,
            );
            expect(cached).toBeDefined();
            expect(cached?.remoteBaseRevision).toBe(base1Sha);
            expect(cached?.remoteBaseRefName).toBe('main');
            expect(cached?.files?.['a.ts']?.newSha).toMatch(/^[0-9a-f]{40}$/);
            expect(cached?.contentSynced).toBe(true);
            expect(server.requests.filter((r) => r.url.includes('/pulls/'))).toEqual([]);

            // Editing a file locally marks contentSynced false
            testRepo.edit(featOrig.changeId);
            testRepo.writeFile('a.ts', 'export const a = 2;\n');
            const [editedEntry] = await jj.getLog({ revision: featOrig.changeId, limit: 1, omitChanges: false });
            await provider.fetchStatuses(
                [
                    {
                        commitId: editedEntry.commit_id,
                        changeId: editedEntry.change_id,
                        description: editedEntry.description,
                        bookmarks: ['feat-bm'],
                        parents: editedEntry.parents,
                        changes: editedEntry.changes,
                    },
                ],
                jj,
            );

            const editedCached = provider.getCachedChangeInfo(
                editedEntry.change_id,
                editedEntry.description,
                ['feat-bm'],
                editedEntry.commit_id,
            );
            expect(editedCached?.contentSynced).toBe(false);
        });

        test('supports multi-commit branch PR clean rebase and scoped computeUnuploadedComparison', async () => {
            testRepo.new(['root()'], 'base 1');
            testRepo.writeFile('base.txt', 'v1\n');
            const base1Sha = testRepo.getCommitId('@');
            testRepo.bookmark('main', base1Sha);

            testRepo.new([base1Sha], 'Branch commit 1');
            testRepo.writeFile('c1.ts', 'export const c1 = 1;\n');
            const c1Orig = testRepo.getChangeAndCommitId('@');

            testRepo.new([c1Orig.commitId], 'Branch commit 2\n\nDetails');
            testRepo.writeFile('c2.ts', 'export const c2 = 2;\n');
            const c2Orig = testRepo.getChangeAndCommitId('@');
            const uploadedHeadSha = c2Orig.commitId;
            testRepo.bookmark('branch-bm', '@');

            testRepo.new([base1Sha], 'upstream advance');
            testRepo.writeFile('upstream.ts', 'export const upstream = true;\n');
            const base2Sha = testRepo.getCommitId('@');
            testRepo.bookmarkMove('main', base2Sha);

            testRepo.rebase({ source: c1Orig.changeId, destination: base2Sha });
            const [rebasedC2] = await jj.getLog({ revision: c2Orig.changeId, limit: 1, omitChanges: false });
            expect(rebasedC2).toBeDefined();

            server.registerPR('branch-bm', {
                id: 'PR_branch_1',
                number: 102,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/test-owner/test-repo/pull/102',
                baseRefName: 'main',
                baseRefOid: base1Sha,
                remoteParents: [c1Orig.commitId],
                currentRevision: uploadedHeadSha,
                commitMessage: 'Branch commit 2\n\nDetails',
                headOwner: 'test-owner',
            });

            const registry = new CodeForgeRegistry();
            registry.register({
                id: 'github',
                create: () => provider,
            });
            const codeForge = new CodeForgeService(testRepo.path, jj, registry, host, NO_OP_LOGGER);

            try {
                await codeForge.detectActiveProvider();
                await codeForge.ensureFreshStatuses([
                    {
                        commitId: rebasedC2.commit_id,
                        changeId: rebasedC2.change_id,
                        description: rebasedC2.description,
                        bookmarks: ['branch-bm'],
                        parents: rebasedC2.parents,
                        changes: rebasedC2.changes,
                    },
                ]);

                const syncedCached = provider.getCachedChangeInfo(
                    rebasedC2.change_id,
                    rebasedC2.description,
                    ['branch-bm'],
                    rebasedC2.commit_id,
                );
                expect(syncedCached?.contentSynced).toBe(true);

                // Modify c2.ts locally while keeping c1.ts and upstream.ts unchanged
                testRepo.edit(c2Orig.changeId);
                testRepo.writeFile('c2.ts', 'export const c2 = 99;\n');
                const [editedC2] = await jj.getLog({ revision: c2Orig.changeId, limit: 1, omitChanges: false });
                await codeForge.ensureFreshStatuses([
                    {
                        commitId: editedC2.commit_id,
                        changeId: editedC2.change_id,
                        description: editedC2.description,
                        bookmarks: ['branch-bm'],
                        parents: editedC2.parents,
                        changes: editedC2.changes,
                    },
                ]);

                const result = await computeUnuploadedComparison(
                    createMock<JjRepository>({ jj, codeForge }),
                    c2Orig.changeId,
                );
                expect(result.unuploadedFilePaths).toEqual(['c2.ts']);
                expect(result.unuploadedFilePaths).not.toContain('c1.ts');
                expect(result.unuploadedFilePaths).not.toContain('upstream.ts');
            } finally {
                codeForge.dispose();
                registry.dispose();
            }
        });

        test('falls back to REST for uncached PR files, binary blobs, 404 caching, and 500 errors', async () => {
            const remoteSha = 'deadbeef'.repeat(5);
            const addedBlobSha = 'aa11'.repeat(10);
            const fallbackBlobSha = 'ff99'.repeat(10);
            const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
            const rawFallbackBytes = new Uint8Array([0x01, 0x02, 0x00, 0xfe, 0xff]);

            server.registerPR('tier2-bm', {
                id: 'PR_tier2',
                number: 202,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/test-owner/test-repo/pull/202',
                baseRefName: 'main',
                currentRevision: remoteSha,
                headOwner: 'test-owner',
                files: [
                    { filename: 'added.png', status: 'added', sha: addedBlobSha },
                    { filename: 'modified.ts', status: 'modified', sha: 'bb22'.repeat(10) },
                    { filename: 'deleted.ts', status: 'removed', sha: null },
                    {
                        filename: 'new-name.ts',
                        previous_filename: 'old-name.ts',
                        status: 'renamed',
                        sha: 'cc33'.repeat(10),
                    },
                ],
            });
            server.registerBlob(addedBlobSha, pngBytes);
            server.registerContent(remoteSha, 'fallback.bin', rawFallbackBytes);

            await provider.fetchStatuses([{ commitId: 'local-commit', bookmarks: ['tier2-bm'] }], jj);
            const cachedInfo = provider.getCachedChangeInfo(undefined, undefined, ['tier2-bm']);
            expect(cachedInfo).toBeDefined();
            expect(cachedInfo?.files).toBeUndefined();

            if (!cachedInfo) {
                throw new Error('Expected cachedInfo to be defined');
            }

            const details = await provider.fetchUploadedRevisionDetails(cachedInfo);
            expect(details?.files).toEqual({
                'added.png': { status: 'A', newSha: addedBlobSha },
                'modified.ts': { status: 'M', newSha: 'bb22'.repeat(10) },
                'deleted.ts': { status: 'D' },
                'new-name.ts': { status: 'R', oldPath: 'old-name.ts', newSha: 'cc33'.repeat(10) },
            });

            // Binary blob via /git/blobs/:sha
            const fetchedPng = await provider.getUploadedFileContent({
                changeId: cachedInfo.id,
                changeNumber: cachedInfo.number,
                revisionId: remoteSha,
                filePath: 'added.png',
                blobSha: addedBlobSha,
            });
            expect(fetchedPng).toEqual(pngBytes);

            // Fallback via /contents/:path?ref=... when blobSha is missing in /git/blobs (404)
            const fetchedRaw = await provider.getUploadedFileContent({
                changeId: cachedInfo.id,
                changeNumber: cachedInfo.number,
                revisionId: remoteSha,
                filePath: '/fallback.bin',
                blobSha: fallbackBlobSha,
            });
            expect(fetchedRaw).toEqual(rawFallbackBytes);

            // 404 returns undefined and is cached
            const reqCountBeforeMissing = server.requests.length;
            const missingFirst = await provider.getUploadedFileContent({
                changeId: cachedInfo.id,
                changeNumber: cachedInfo.number,
                revisionId: remoteSha,
                filePath: 'does-not-exist.txt',
            });
            expect(missingFirst).toBeUndefined();
            const missingSecond = await provider.getUploadedFileContent({
                changeId: cachedInfo.id,
                changeNumber: cachedInfo.number,
                revisionId: remoteSha,
                filePath: 'does-not-exist.txt',
            });
            expect(missingSecond).toBeUndefined();
            expect(server.requests.length).toBe(reqCountBeforeMissing + 1);

            // 500 throws without caching so retry succeeds once healthy
            const retryBytes = new Uint8Array([10, 20, 30, 40]);
            server.registerContent(remoteSha, 'transient.bin', retryBytes);
            server.failRestWithStatus = 500;
            await expect(
                provider.getUploadedFileContent({
                    changeId: cachedInfo.id,
                    changeNumber: cachedInfo.number,
                    revisionId: remoteSha,
                    filePath: 'transient.bin',
                }),
            ).rejects.toThrow('status 500');

            server.failRestWithStatus = undefined;
            const recovered = await provider.getUploadedFileContent({
                changeId: cachedInfo.id,
                changeNumber: cachedInfo.number,
                revisionId: remoteSha,
                filePath: 'transient.bin',
            });
            expect(recovered).toEqual(retryBytes);
        });

        test('treats locally split commits matching a 1-commit PR as contentSynced', async () => {
            testRepo.new(['root()'], 'base');
            testRepo.writeFile('base.txt', 'base\n');
            const baseSha = testRepo.getCommitId('@');
            testRepo.bookmark('main', baseSha);

            // Uploaded commit adds f1.ts and f2.ts together in a single remote commit
            testRepo.new([baseSha], 'Combined PR\n\nBody');
            testRepo.writeFile('f1.ts', 'export const f1 = 1;\n');
            testRepo.writeFile('f2.ts', 'export const f2 = 2;\n');
            const uploaded = testRepo.getChangeAndCommitId('@');

            // Local history splits the same changes into 2 commits above main
            testRepo.new([baseSha], 'Part 1');
            testRepo.writeFile('f1.ts', 'export const f1 = 1;\n');
            const part1 = testRepo.getChangeAndCommitId('@');

            testRepo.new([part1.commitId], 'Combined PR\n\nBody');
            testRepo.writeFile('f2.ts', 'export const f2 = 2;\n');
            const part2 = testRepo.getChangeAndCommitId('@');
            testRepo.bookmark('split-bm', '@');

            server.registerPR('split-bm', {
                id: 'PR_split',
                number: 103,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/test-owner/test-repo/pull/103',
                baseRefName: 'main',
                baseRefOid: baseSha,
                remoteParents: [baseSha],
                currentRevision: uploaded.commitId,
                commitMessage: 'Combined PR\n\nBody',
                headOwner: 'test-owner',
            });

            const [part2Entry] = await jj.getLog({ revision: part2.changeId, limit: 1, omitChanges: false });
            await provider.fetchStatuses(
                [
                    {
                        commitId: part2Entry.commit_id,
                        changeId: part2Entry.change_id,
                        description: part2Entry.description,
                        bookmarks: ['split-bm'],
                        parents: part2Entry.parents,
                        changes: part2Entry.changes,
                    },
                ],
                jj,
            );

            const cached = provider.getCachedChangeInfo(
                part2Entry.change_id,
                part2Entry.description,
                ['split-bm'],
                part2Entry.commit_id,
            );
            expect(cached?.contentSynced).toBe(true);
        });

        test('paginates /pulls/:number/files across multiple pages, handles 401, and avoids partial local range fallback', async () => {
            const files = Array.from({ length: 105 }, (_, i) => ({
                filename: `src/file-${String(i).padStart(3, '0')}.ts`,
                status: 'modified',
                sha: `${i.toString(16).padStart(4, '0')}${'a'.repeat(36)}`,
            }));
            const remoteSha = 'abcd1234'.repeat(5);
            const missingBaseSha = '99990000'.repeat(5);

            // Create a local commit that exists in .git, while remoteBaseRevision does NOT exist locally
            testRepo.new(['root()'], 'Local head present');
            testRepo.writeFile('head-only.ts', 'export const h = 1;\n');
            const localHead = testRepo.getChangeAndCommitId('@');
            testRepo.bookmark('multi-page-bm', '@');

            server.registerPR('multi-page-bm', {
                id: 'PR_paged',
                number: 303,
                state: 'OPEN',
                mergeable: 'MERGEABLE',
                url: 'https://github.com/upstream-org/upstream-repo/pull/303',
                baseRefName: 'main',
                baseRefOid: missingBaseSha,
                remoteParents: ['88887777'.repeat(5)], // multi-commit / shifted base
                currentRevision: localHead.commitId,
                commitMessage: 'Local head present',
                files,
            });

            await provider.fetchStatuses(
                [
                    {
                        commitId: localHead.commitId,
                        changeId: localHead.changeId,
                        description: 'Local head present',
                        bookmarks: ['multi-page-bm'],
                    },
                ],
                jj,
            );
            const cachedAfterFetch = provider.getCachedChangeInfo(undefined, undefined, ['multi-page-bm']);
            // Must NOT populate partial 1-commit local files when remoteBaseRevision is missing from local .git
            expect(cachedAfterFetch?.files).toBeUndefined();

            if (!cachedAfterFetch) {
                throw new Error('Expected cachedAfterFetch to be defined');
            }
            const pagedDetails = await provider.fetchUploadedRevisionDetails(cachedAfterFetch);
            expect(Object.keys(pagedDetails?.files ?? {})).toHaveLength(105);
            expect(pagedDetails?.files['src/file-104.ts']?.newSha).toBe(files[104].sha);
            expect(server.requests.some((r) => r.url.includes('page=2'))).toBe(true);

            // Clearing main bookmark cache still preserves prOwnerRepoByKey target for /upstream-org/upstream-repo/
            (setPrivate as (obj: unknown, key: string, val: unknown) => void)(provider, 'cache', new Map());
            const page2Blob = new Uint8Array([1, 2, 3, 4]);
            server.registerBlob(files[104].sha, page2Blob);
            const fetchedAfterCacheEvict = await provider.getUploadedFileContent({
                changeId: cachedAfterFetch.id,
                changeNumber: cachedAfterFetch.number,
                revisionId: remoteSha,
                filePath: 'src/file-104.ts',
                blobSha: files[104].sha,
            });
            expect(fetchedAfterCacheEvict).toEqual(page2Blob);
            expect(server.requests.some((r) => r.url.includes('/repos/upstream-org/upstream-repo/git/blobs/'))).toBe(
                true,
            );

            // HTTP 401 clears invalid credential
            server.failRestWithStatus = 401;
            await expect(
                provider.getUploadedFileContent({
                    changeId: cachedAfterFetch.id,
                    changeNumber: cachedAfterFetch.number,
                    revisionId: remoteSha,
                    filePath: 'auth-fail.ts',
                }),
            ).rejects.toThrow('401 Unauthorized');
            expect(mockAuthManager.clearInvalidCredential).toHaveBeenCalled();
        });
    });

    describe('GitHub Enterprise support', () => {
        let originalEnterpriseToken: string | undefined;

        beforeEach(() => {
            originalEnterpriseToken = process.env.JJ_VIEW_GITHUB_ENTERPRISE_TOKEN;
        });

        afterEach(() => {
            if (originalEnterpriseToken === undefined) {
                delete process.env.JJ_VIEW_GITHUB_ENTERPRISE_TOKEN;
            } else {
                process.env.JJ_VIEW_GITHUB_ENTERPRISE_TOKEN = originalEnterpriseToken;
            }
        });

        test('detects GHES remotes via jj-view.github.host, handles ports/subpaths, and rejects 3-segment subgroups', async () => {
            host.config.set('github.host', 'ghe.corp.com:8443/git');

            expect(
                await provider.detect('/ws', [{ name: 'origin', url: 'https://ghe.corp.com/git/eng/my-app.git' }]),
            ).toBe(true);
            expect(provider.authScopeId).toBe('github:ghe.corp.com:8443');

            expect(
                await provider.detect('/ws', [
                    { name: 'origin', url: 'ssh://git@ghe.corp.com:2222/git/eng/my-app.git' },
                ]),
            ).toBe(true);

            // Reject multi-level GitLab subgroups
            expect(
                await provider.detect('/ws', [{ name: 'origin', url: 'git@ghe.corp.com:git/team/sub/repo.git' }]),
            ).toBe(false);
            expect(accessPrivate<string | undefined>(provider, 'githubHost')).toBeUndefined();
        });

        test('falls back to github-enterprise.uri, prefers jj-view.github.host, and preserves github.com coexistence', async () => {
            host.auth.setProviderHost('github-enterprise', 'https://uri.corp.com');
            expect(await provider.detect('/ws', [{ name: 'origin', url: 'git@uri.corp.com:org/app.git' }])).toBe(true);
            expect(provider.authScopeId).toBe('github:uri.corp.com');

            // jj-view.github.host takes precedence over github-enterprise.uri
            host.config.set('github.host', 'https://override.corp.com');
            expect(
                await provider.detect('/ws', [{ name: 'origin', url: 'https://override.corp.com/org/app.git' }]),
            ).toBe(true);
            expect(provider.authScopeId).toBe('github:override.corp.com');

            // Public github.com still works when global jj-view.github.host is set
            expect(
                await provider.detect('/ws', [{ name: 'origin', url: 'https://github.com/octocat/hello.git' }]),
            ).toBe(true);
            expect(provider.authScopeId).toBe('github');
        });

        test('auto-detects *.ghe.com and ssh.<tenant>.ghe.com without configuration', async () => {
            expect(
                await provider.detect('/ws', [{ name: 'origin', url: 'git@ssh.acme.ghe.com:platform/core.git' }]),
            ).toBe(true);
            expect(provider.authScopeId).toBe('github:acme.ghe.com');
            expect(accessPrivate<string | undefined>(provider, 'githubHost')).toBe('https://acme.ghe.com');
        });

        test('derives GraphQL and REST API URLs for github.com, *.ghe.com, GHES, and loopback servers', () => {
            const priv = exposePrivate<{
                getGraphqlApiUrl(hostUrl?: string): string;
                getRestApiBaseUrl(gqlUrl: string): string;
            }>(provider);
            const getGql = priv.getGraphqlApiUrl.bind(provider);
            const getRest = priv.getRestApiBaseUrl.bind(provider);

            expect(getGql('https://github.com')).toBe('https://api.github.com/graphql');
            expect(getRest('https://api.github.com/graphql')).toBe('https://api.github.com');

            expect(getGql('https://acme.ghe.com')).toBe('https://api.acme.ghe.com/graphql');
            expect(getGql('https://api.acme.ghe.com')).toBe('https://api.acme.ghe.com/graphql');
            expect(getRest('https://api.acme.ghe.com/graphql')).toBe('https://api.acme.ghe.com');

            expect(getGql('https://ghe.corp.com:8443')).toBe('https://ghe.corp.com:8443/api/graphql');
            expect(getRest('https://ghe.corp.com:8443/api/graphql')).toBe('https://ghe.corp.com:8443/api/v3');

            expect(getGql('https://ghe.corp.com/sub')).toBe('https://ghe.corp.com/sub/api/graphql');
            expect(getRest('https://ghe.corp.com/sub/api/graphql')).toBe('https://ghe.corp.com/sub/api/v3');

            expect(getRest('http://127.0.0.1:4321')).toBe('http://127.0.0.1:4321');
            expect(getRest('http://127.0.0.1:4321/api/graphql')).toBe('http://127.0.0.1:4321/api/v3');
        });

        test('scopes allowedOwners to winning host and clears caches when switching hosts', async () => {
            host.config.set('github.host', 'https://ghe.corp.com');
            await provider.detect('/ws', [
                { name: 'origin', url: 'https://ghe.corp.com/corp-owner/repo.git' },
                { name: 'upstream', url: 'https://ghe.corp.com/main-owner/repo.git' },
                { name: 'other', url: 'https://github.com/unrelated-owner/repo.git' },
            ]);
            const allowedOwners = accessPrivate<Set<string>>(provider, 'allowedOwners');
            expect(allowedOwners).toEqual(new Set(['corp-owner', 'main-owner']));

            const cache = accessPrivate<Map<string, CodeForgeChangeInfo>>(provider, 'cache');
            cache.set('bm', createMock<CodeForgeChangeInfo>({ id: '1', number: 1 }));

            // Same owner/repo on github.com must still clear cache when host changes
            await provider.detect('/ws', [{ name: 'origin', url: 'https://github.com/main-owner/repo.git' }]);
            expect(cache.size).toBe(0);
        });

        test('isolates per-host secrets, JJ_VIEW_GITHUB_ENTERPRISE_TOKEN, and OAuth host matching', async () => {
            host.config.set('github.host', 'https://ghe.corp.com');
            await provider.detect('/ws', [{ name: 'origin', url: 'https://ghe.corp.com/org/app.git' }]);

            // JJ_VIEW_GITHUB_TOKEN for github.com must NOT count as auth for GHE
            process.env.JJ_VIEW_GITHUB_TOKEN = 'dotcom-token';
            delete process.env.JJ_VIEW_GITHUB_ENTERPRISE_TOKEN;
            vi.mocked(mockAuthManager.secrets.has).mockResolvedValue(false);
            expect(await provider.hasAuth()).toBe(false);

            // Setting JJ_VIEW_GITHUB_ENTERPRISE_TOKEN enables GHE auth
            process.env.JJ_VIEW_GITHUB_ENTERPRISE_TOKEN = 'ghe-env-token';
            expect(await provider.hasAuth()).toBe(true);
            delete process.env.JJ_VIEW_GITHUB_ENTERPRISE_TOKEN;

            // Mismatched github-enterprise.uri disables OAuth and prepends Settings shortcut in VS Code
            host.auth.setProviderHost('github-enterprise', 'https://other.corp.com');
            vi.mocked(mockAuthManager.hasOAuthSession).mockResolvedValue(true);
            expect(await provider.hasAuth()).toBe(false);
            expect(mockAuthManager.hasOAuthSession).not.toHaveBeenCalled();

            vi.mocked(mockAuthManager.getAuthManageItems).mockResolvedValue([]);
            const mismatchItems = await provider.getAuthManageItems();
            expect(mismatchItems[0].label).toContain('Configure GitHub Enterprise OAuth URI');
            await mismatchItems[0].execute();
            expect(host.nav.settingsOpened).toContain('github-enterprise.uri');

            // Standalone web mode (supportsOAuth === false) omits the VS Code Settings shortcut
            host.auth.supportsOAuth = false;
            const webItems = await provider.getAuthManageItems();
            expect(webItems).toEqual([]);
            host.auth.supportsOAuth = true;

            // Matching github-enterprise.uri enables github-enterprise OAuth
            host.auth.setProviderHost('github-enterprise', 'https://ghe.corp.com');
            expect(await provider.hasAuth()).toBe(true);
            expect(mockAuthManager.hasOAuthSession).toHaveBeenCalledWith('github:ghe.corp.com', ['repo'], {
                oauthProviderId: 'github-enterprise',
            });

            // getSessionCredential uses host-scoped key, env var, and github-enterprise OAuth provider
            const getSession = exposePrivate<{ getSessionCredential(): Promise<AuthCredential | undefined> }>(
                provider,
            ).getSessionCredential.bind(provider);
            await getSession();
            expect(mockAuthManager.getSessionCredential).toHaveBeenCalledWith(
                'github:ghe.corp.com',
                expect.objectContaining({
                    envTokenKey: 'JJ_VIEW_GITHUB_ENTERPRISE_TOKEN',
                    secretTokenKey: 'github_token:ghe.corp.com',
                    oauthProviderId: 'github-enterprise',
                    disableOAuth: false,
                    displayName: 'GitHub',
                }),
            );
        });

        test('fetches PR statuses, uploaded details, and clears host-scoped secret on 401 using jj-view.github.host only', async () => {
            const gheServer = new FakeGitHubServer();
            const gheUrl = await gheServer.start();
            const testRepo = new TestRepo();
            const originalApiUrl = process.env.JJ_VIEW_GITHUB_API_URL;
            delete process.env.JJ_VIEW_GITHUB_API_URL;

            try {
                testRepo.init();
                testRepo.addRemote('origin', `${gheUrl}/corp-org/corp-repo.git`);
                testRepo.new(['root()'], 'GHE commit');
                testRepo.writeFile('ghe.ts', 'export const ghe = true;\n');
                const ids = testRepo.getChangeAndCommitId('@');
                testRepo.bookmark('ghe-feature', '@');

                gheServer.registerPR('ghe-feature', {
                    id: 'PR_ghe_1',
                    number: 77,
                    state: 'OPEN',
                    mergeable: 'MERGEABLE',
                    url: `${gheUrl}/corp-org/corp-repo/pull/77`,
                    currentRevision: ids.commitId,
                    commitMessage: 'GHE commit',
                    headOwner: 'corp-org',
                    files: [{ filename: 'ghe.ts', status: 'added', sha: 'a'.repeat(40) }],
                });

                host.config.set('github.host', gheUrl);
                const detected = await provider.detect(testRepo.path, [
                    { name: 'origin', url: `${gheUrl}/corp-org/corp-repo.git` },
                ]);
                expect(detected).toBe(true);

                const jj = new JjService(testRepo.path, NO_OP_LOGGER);
                const changed = await provider.fetchStatuses(
                    [
                        {
                            commitId: ids.commitId,
                            changeId: ids.changeId,
                            description: 'GHE commit',
                            bookmarks: ['ghe-feature'],
                        },
                    ],
                    jj,
                );
                expect(changed).toBe(true);
                expect(gheServer.requests.some((r) => r.url === '/api/graphql')).toBe(true);

                const cached = provider.getCachedChangeInfo(ids.changeId, 'GHE commit', ['ghe-feature'], ids.commitId);
                expect(cached?.number).toBe(77);
                if (!cached) {
                    throw new Error('Expected cached change info to be defined');
                }

                // REST 401 invalidates the host-scoped providerId
                gheServer.failRestWithStatus = 401;
                await expect(
                    provider.fetchUploadedRevisionDetails({
                        ...cached,
                        files: undefined,
                    }),
                ).rejects.toThrow('401 Unauthorized');
                expect(mockAuthManager.clearInvalidCredential).toHaveBeenCalledWith({
                    providerId: `github:${new URL(gheUrl).host}`,
                    credential: { kind: 'bearer', token: 'test-token' },
                });
            } finally {
                if (originalApiUrl === undefined) {
                    delete process.env.JJ_VIEW_GITHUB_API_URL;
                } else {
                    process.env.JJ_VIEW_GITHUB_API_URL = originalApiUrl;
                }
                await testRepo.dispose();
                await gheServer.stop();
            }
        });

        test('clears caches on non-GitHub transition and resets unavailable state on re-detection', async () => {
            await provider.detect('/ws', [{ name: 'origin', url: 'https://github.com/org/repo.git' }]);
            const cache = accessPrivate<Map<string, CodeForgeChangeInfo>>(provider, 'cache');
            cache.set('bm', createMock<CodeForgeChangeInfo>({ id: '1', number: 1 }));

            expect(await provider.detect('/ws', [{ name: 'origin', url: 'https://gitlab.com/org/repo.git' }])).toBe(
                false,
            );
            expect(cache.size).toBe(0);

            vi.mocked(mockAuthManager.setProviderUnavailable).mockClear();
            expect(await provider.detect('/ws', [{ name: 'origin', url: 'https://github.com/org/repo.git' }])).toBe(
                true,
            );
            expect(mockAuthManager.setProviderUnavailable).toHaveBeenCalledWith('github', false);
        });

        test('detached PAT callback from getSessionCredential stores token under the snapshotted host', async () => {
            host.config.set('github.host', 'https://ghe-a.corp.com');
            await provider.detect('/ws', [{ name: 'origin', url: 'https://ghe-a.corp.com/org/repo.git' }]);

            let capturedAlternative: { execute: () => Promise<AuthResult> } | undefined;
            vi.mocked(mockAuthManager.getSessionCredential).mockImplementation(async (_id, opts) => {
                capturedAlternative = opts.alternativeChoice;
                return undefined;
            });

            const getSession = exposePrivate<{ getSessionCredential(): Promise<AuthCredential | undefined> }>(
                provider,
            ).getSessionCredential.bind(provider);
            await getSession();

            // Switch provider to a different host before the user clicks "Enter PAT"
            host.config.set('github.host', 'https://ghe-b.corp.com');
            await provider.detect('/ws', [{ name: 'origin', url: 'https://ghe-b.corp.com/org/other.git' }]);

            await capturedAlternative?.execute();
            expect(mockAuthManager.promptForPat).toHaveBeenCalledWith(
                expect.objectContaining({
                    providerId: 'github:ghe-a.corp.com',
                    secretTokenKey: 'github_token:ghe-a.corp.com',
                }),
            );
        });
    });
});
