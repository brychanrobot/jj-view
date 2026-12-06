/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect } from '@playwright/test';
import { ACK_REPLY_TEXT, DONE_REPLY_TEXT } from '../../core/comments-constants';
import { FakeGitHubServer } from '../helpers/fake-github-server';
import { buildGraph, type CommitDefinition, TestRepo } from '../test-repo';
import {
    expectBadgeLink,
    expectNotificationToast,
    focusJJLog,
    focusSCM,
    getReviewWidget,
    locateQuickInputItem,
    locateQuickInputWidget,
    openFileInEditor,
    pickQuickPickItem,
    replyAndResolve,
    replyToCommentThread,
    replyWithAck,
    replyWithDone,
    resolveCommentThread,
    test,
    unresolveCommentThread,
    waitForCommentThreadsCount,
    waitForLogCommitRow,
    waitForQuickInput,
    waitForThreadState,
} from './e2e-helpers';

test.describe('GitHub Integration E2E', () => {
    let github: FakeGitHubServer;

    test.beforeAll(async () => {
        github = new FakeGitHubServer();
        await github.start();
    });

    test.afterAll(async () => {
        await github.stop();
    });

    test.beforeEach(() => {
        github.clear();
    });

    test('Detects GitHub PR status via bookmark', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', 'https://github.com/test-owner/test-repo.git');

        const graph: CommitDefinition[] = [
            { label: 'base', description: 'base' },
            { label: 'pr-commit', parents: ['base'], description: 'PR Commit', bookmarks: ['my-feature-branch'] },
        ];

        const commits = await buildGraph(repo, graph);

        github.registerPR('my-feature-branch', {
            id: 'pr_node_id_123',
            number: 42,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/test-owner/test-repo/pull/42',
            currentRevision: commits['pr-commit'].commitId,
            unresolvedComments: 3,
        });

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const row = await waitForLogCommitRow(page, 'PR Commit');

        // Verify PR label is shown with correct number and URL
        await expectBadgeLink(row, 'PR #42', 'https://github.com/test-owner/test-repo/pull/42');

        // Verify unresolved comments bubble is shown
        await expect(row.getByTitle('3 Unresolved Comments')).toBeVisible();

        // Since commit ID matches currentRevision, upload button should NOT be visible
        const uploadButton = row.getByRole('button', { name: 'Upload changes to GitHub' });
        await expect(uploadButton).not.toBeVisible();
    });

    test('Shows Upload button when content is out of sync and performs upload', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', 'https://github.com/test-owner/test-repo.git');

        const graph: CommitDefinition[] = [
            { label: 'base', description: 'base' },
            {
                label: 'out-of-sync-commit',
                parents: ['base'],
                description: 'Out of Sync Commit',
                bookmarks: ['my-feature-branch-2'],
            },
        ];

        const commits = await buildGraph(repo, graph);

        // Register with mismatched revision
        github.registerPR('my-feature-branch-2', {
            id: 'pr_node_id_456',
            number: 101,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/test-owner/test-repo/pull/101',
            currentRevision: 'different-commit-sha',
        });

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
                'jj-view.uploadCommand': 'describe -m uploaded_successfully',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const row = await waitForLogCommitRow(page, 'Out of Sync Commit');

        // Verify PR label and URL
        await expectBadgeLink(row, 'PR #101', 'https://github.com/test-owner/test-repo/pull/101');

        // Verify upload button is visible
        const uploadButton = row.getByRole('button', { name: 'Upload changes to GitHub' });
        await expect(uploadButton).toBeVisible();

        // Click upload button
        await uploadButton.click();

        const changeId = commits['out-of-sync-commit'].changeId;
        await expect(async () => {
            const desc = repo.getDescription(changeId);
            expect(desc).toContain('uploaded_successfully');
        }).toPass({ timeout: 15000 });
    });

    test('PR badge is only shown on local bookmark commits, and parent/structure sync indicators are correct', async ({
        vscode,
    }) => {
        const remoteRepo = new TestRepo();
        remoteRepo.init();

        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', remoteRepo.path);
        repo.addRemote('origin-github', 'https://github.com/test-owner/test-repo.git');
        repo.config('remotes.origin.auto-track-bookmarks', '"*"');

        // Create the parent commit
        const graph: CommitDefinition[] = [
            { label: 'base', parents: ['root()'], description: 'base' },
            { label: 'parent', parents: ['base'], description: 'Parent Commit', bookmarks: ['my-pr-branch'] },
        ];
        const commits = await buildGraph(repo, graph);

        // Push it to create the remote bookmark on parent
        repo.gitPush('my-pr-branch');
        remoteRepo.gitImport();

        // Create the child commit on top of parent, and move the local bookmark there
        const parentChangeId = commits.parent.changeId;
        repo.new([parentChangeId], 'Child Commit');
        const childChangeId = repo.getChangeId('@');
        repo.bookmarkMove('my-pr-branch', childChangeId);

        // Register the PR on the fake GitHub server for the branch
        const parentCommitId = commits.parent.commitId;
        github.registerPR('my-pr-branch', {
            id: 'pr_node_id_789',
            number: 42,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/test-owner/test-repo/pull/42',
            currentRevision: parentCommitId,
        });

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const childRow = await waitForLogCommitRow(page, 'Child Commit');
        const parentRow = await waitForLogCommitRow(page, 'Parent Commit');

        // 1. Child row should show the PR #42 badge and URL (since it has local bookmark)
        await expectBadgeLink(childRow, 'PR #42', 'https://github.com/test-owner/test-repo/pull/42');

        // 2. Parent row should NOT show the PR #42 badge (since it only has remote bookmark)
        await expect(parentRow.locator('a', { hasText: 'PR #42' })).not.toBeVisible();

        // 3. Child row has local changes that need upload, and parent has correct structure (no parent mismatch).
        // So the child row upload button should NOT show the parent mismatch title.
        const uploadButton = childRow.getByRole('button', { name: 'Upload changes to GitHub' });
        await expect(uploadButton).toBeVisible();
        await expect(uploadButton).toHaveAttribute('title', 'Local changes need upload (Click to push)');
    });

    test('Manages GitHub auth choices via Quick Pick', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', 'https://github.com/test-owner/test-repo.git');

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
            },
        );

        await focusSCM(page);

        // Click the Manage Auth button in the Source Control title bar
        const manageAuthButton = page.getByRole('button', { name: 'Manage Code Forge Authentication' }).first();
        await expect(manageAuthButton).toBeVisible({ timeout: 15000 });
        await manageAuthButton.click();

        // Now the custom Quick Pick should be visible. Let's select "Disable Authentication Prompts"
        await pickQuickPickItem(page, /Disable Authentication Prompts/);

        // Verify confirmation message or state by checking that the quick pick closed
        const quickPick = locateQuickInputWidget(page);
        await expect(quickPick).not.toBeVisible();
    });

    test('Manages GitHub PAT flow via Quick Pick', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', 'https://github.com/test-owner/test-repo.git');

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
            },
            true, // showNotifications = true
        );

        await focusSCM(page);

        // Click the Manage Auth button in the Source Control title bar
        const manageAuthButton = page.getByRole('button', { name: 'Manage Code Forge Authentication' }).first();
        await expect(manageAuthButton).toBeVisible({ timeout: 15000 });
        await manageAuthButton.click();

        // Check that the items "Sign In (OAuth)" and "Enter Personal Access Token (PAT)" are present
        const quickPick = locateQuickInputWidget(page).filter({ visible: true });
        await expect(locateQuickInputItem(page, 'Enter Personal Access Token (PAT)')).toBeVisible();

        // Click "Enter Personal Access Token (PAT)"
        await pickQuickPickItem(page, /Enter Personal Access Token/);

        // Wait for the showInputBox input to appear
        const input = await waitForQuickInput(page);
        await input.focus();
        await input.fill('ghp_test-mock-token');
        await input.press('Enter');

        // Wait for input box to close
        await expect(quickPick).not.toBeVisible();

        // Re-open the Manage Auth menu
        await focusSCM(page);
        await manageAuthButton.click();
        await expect(quickPick).toBeVisible();

        // Verify "Update Personal Access Token (PAT)" and "Clear Personal Access Token (PAT)" are now visible
        await expect(locateQuickInputItem(page, 'Update Personal Access Token (PAT)')).toBeVisible();
        await expect(locateQuickInputItem(page, 'Clear Personal Access Token (PAT)')).toBeVisible();

        // Click "Clear Personal Access Token (PAT)"
        await pickQuickPickItem(page, /Clear Personal Access Token/);

        // Wait for menu to close
        await expect(quickPick).not.toBeVisible();

        // Wait for the success toast to appear, indicating the deletion is complete
        await expectNotificationToast(page, 'Successfully cleared stored GitHub Personal Access Token');

        // Re-open again to confirm it reverted back to "Enter Personal Access Token (PAT)"
        await expect(async () => {
            const isVisible = await quickPick.isVisible();
            if (isVisible) {
                await page.keyboard.press('Escape');
                await expect(quickPick).not.toBeVisible();
            }
            await focusSCM(page);
            await manageAuthButton.click();
            await expect(locateQuickInputItem(page, 'Enter Personal Access Token (PAT)')).toBeVisible({
                timeout: 2000,
            });
        }).toPass({ timeout: 15000 });

        await expect(locateQuickInputItem(page, 'Clear Personal Access Token (PAT)')).not.toBeVisible();
        await page.keyboard.press('Escape');
        await expect(quickPick).not.toBeVisible();
    });

    test('Detects PR from fork targeting mainline repo', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', 'https://github.com/mainline-owner/mainline-repo.git');
        repo.addRemote('fork', 'https://github.com/fork-owner/fork-repo.git');

        const graph: CommitDefinition[] = [
            { label: 'base', description: 'base' },
            { label: 'fork-commit', parents: ['base'], description: 'Fork Commit', bookmarks: ['my-fork-branch'] },
        ];

        const commits = await buildGraph(repo, graph);

        github.registerPR('my-fork-branch', {
            id: 'pr_node_id_fork',
            number: 99,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/mainline-owner/mainline-repo/pull/99',
            currentRevision: commits['fork-commit'].commitId,
            headOwner: 'fork-owner',
        });

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const row = await waitForLogCommitRow(page, 'Fork Commit');

        // Verify PR badge is shown with correct number and URL (even though the headOwner is 'fork-owner')
        await expectBadgeLink(row, 'PR #99', 'https://github.com/mainline-owner/mainline-repo/pull/99');
    });

    test('Detects PR in the parent repo when origin is a fork', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        // Only the fork is a remote, so it is the repo that gets queried; its PRs live in the parent.
        repo.addRemote('origin', 'https://github.com/fork-owner/fork-repo.git');

        const graph: CommitDefinition[] = [
            { label: 'base', description: 'base' },
            { label: 'fork-commit', parents: ['base'], description: 'Fork Commit', bookmarks: ['my-fork-branch'] },
        ];

        const commits = await buildGraph(repo, graph);

        github.isFork = true;
        github.registerParentPR('my-fork-branch', {
            id: 'pr_node_id_parent',
            number: 77,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/mainline-owner/mainline-repo/pull/77',
            currentRevision: commits['fork-commit'].commitId,
            headOwner: 'fork-owner',
        });

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const row = await waitForLogCommitRow(page, 'Fork Commit');

        await expectBadgeLink(row, 'PR #77', 'https://github.com/mainline-owner/mainline-repo/pull/77');
    });

    test('Does not query the parent repo when origin is not a fork', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', 'https://github.com/test-owner/test-repo.git');

        const graph: CommitDefinition[] = [
            { label: 'base', description: 'base' },
            { label: 'pr-commit', parents: ['base'], description: 'Plain PR Commit', bookmarks: ['plain-branch'] },
        ];

        const commits = await buildGraph(repo, graph);

        github.registerPR('plain-branch', {
            id: 'pr_node_id_plain',
            number: 55,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/test-owner/test-repo/pull/55',
            currentRevision: commits['pr-commit'].commitId,
        });

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const row = await waitForLogCommitRow(page, 'Plain PR Commit');
        await expectBadgeLink(row, 'PR #55', 'https://github.com/test-owner/test-repo/pull/55');

        const statusQueries = github.requests.map((r) => r.body).filter((b) => b.includes('plain-branch'));
        expect(statusQueries.length).toBeGreaterThan(0);
        expect(statusQueries.every((b) => !b.includes('parent {'))).toBe(true);
    });

    test('Clicks unresolved comments bubble and fetches comments', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', 'https://github.com/test-owner/test-repo.git');

        const graph: CommitDefinition[] = [
            { label: 'base', description: 'base' },
            {
                label: 'pr-commit',
                parents: ['base'],
                description: 'PR Commit',
                bookmarks: ['my-feature-branch'],
                files: {
                    'file.txt': 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\n',
                },
            },
        ];

        const commits = await buildGraph(repo, graph);

        github.registerPR('my-feature-branch', {
            id: 'pr_node_id_123',
            number: 42,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/test-owner/test-repo/pull/42',
            currentRevision: commits['pr-commit'].commitId,
            unresolvedComments: 3,
        });

        github.registerReviewThreads('pr_node_id_123', [
            {
                id: 'thread-1',
                isResolved: false,
                path: 'file.txt',
                line: 10,
                comments: [
                    {
                        id: 'c-1',
                        body: 'Review comment',
                        createdAt: '2026-06-30T12:00:00Z',
                        author: { login: 'reviewer' },
                    },
                ],
            },
        ]);

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        try {
            await focusJJLog(page);

            const row = await waitForLogCommitRow(page, 'PR Commit');
            const bubble = row.getByTitle('3 Unresolved Comments');
            await expect(bubble).toBeVisible();

            // Clicks unresolved comments bubble to focus and fetch comments
            await bubble.click();

            // Wait until the fake server receives a request for the review threads
            await expect
                .poll(() => {
                    return github.requests.some((req) => req.body.includes('reviewThreads('));
                })
                .toBe(true);

            // Wait for CommentsManager to parse and populate the threads
            await waitForCommentThreadsCount(vscode);

            // Open the file in the editor to show the review widget
            await openFileInEditor(vscode, page, 'file.txt', repo);

            // Wait for the review widget to appear in the editor DOM
            const reviewWidget = await getReviewWidget(page, 'Review comment');

            // Type and submit the reply
            await replyToCommentThread(page, reviewWidget, 'My GitHub E2E reply');

            // Assert that the fake server receives the reply request
            await expect
                .poll(() => {
                    return github.requests.some((req) => req.body.includes('addPullRequestReviewThreadReply'));
                })
                .toBe(true);

            github.clearRequests();

            // Wait for the reply to be rendered in the UI
            await expect(reviewWidget).toContainText('My GitHub E2E reply');

            // Resolve the thread
            await resolveCommentThread(reviewWidget);

            // Assert that the fake server receives the resolve request
            await expect
                .poll(() => {
                    return github.requests.some((req) => req.body.includes('resolveReviewThread'));
                })
                .toBe(true);

            github.clearRequests();

            // Wait for CommentsManager to update the thread to resolved & collapsed
            await waitForThreadState(vscode, 'resolved', 0);

            // Wait for the review widget to be hidden
            await expect(page.locator('.review-widget')).toBeHidden();

            // Expand the thread since resolving it collapsed it
            await page.locator('.comment-range-glyph').first().click();

            // Wait for the review widget to appear in the editor DOM again
            const reviewWidget2 = await getReviewWidget(page, 'Review comment');

            // Unresolve the thread
            await unresolveCommentThread(reviewWidget2);

            // Assert that the fake server receives the unresolve request
            await expect
                .poll(() => {
                    return github.requests.some((req) => req.body.includes('unresolveReviewThread'));
                })
                .toBe(true);
        } finally {
        }
    });

    test('Can copy unresolved comments to clipboard', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', 'https://github.com/test-owner/test-repo.git');

        const graph: CommitDefinition[] = [
            {
                label: 'base',
                parents: ['root()'],
                description: 'base',
            },
            {
                label: 'pr-commit',
                parents: ['base'],
                description: 'PR Commit',
                bookmarks: ['my-feature-branch'],
                files: {
                    'file.txt': 'line 1\nline 2\nline 3\nline 4\nline 5\n',
                },
            },
        ];

        const commits = await buildGraph(repo, graph);

        github.registerPR('my-feature-branch', {
            id: 'pr_node_id_123',
            number: 42,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/test-owner/test-repo/pull/42',
            currentRevision: commits['pr-commit'].commitId,
            unresolvedComments: 1,
        });

        github.registerReviewThreads('pr_node_id_123', [
            {
                id: 'thread-1',
                isResolved: false,
                path: 'file.txt',
                line: 3,
                comments: [
                    {
                        id: 'c-1',
                        body: 'Review comment body',
                        createdAt: '2026-06-30T12:00:00Z',
                        author: { login: 'reviewer' },
                    },
                ],
            },
        ]);

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const row = await waitForLogCommitRow(page, 'PR Commit');
        const bubble = row.getByTitle('1 Unresolved Comment');
        await expect(bubble).toBeVisible();

        // Click unresolved comments bubble to focus and fetch comments
        await bubble.click();

        // Wait until the fake server receives a request for the review threads
        await expect
            .poll(() => {
                return github.requests.some((req) => req.body.includes('reviewThreads('));
            })
            .toBe(true);

        // Wait for CommentsManager to parse and populate the threads
        await waitForCommentThreadsCount(vscode);

        // Clear clipboard first
        await vscode.evaluate(async (vscode) => {
            await vscode.env.clipboard.writeText('');
        });

        // Trigger the copy command
        await vscode.executeCommand('jj-view.copyUnresolvedComments');

        // Verify clipboard content
        await expect
            .poll(async () => {
                return await vscode.evaluate(async (vscode) => {
                    return await vscode.env.clipboard.readText();
                });
            })
            .toContain('### Unresolved Comments for PR #42');

        await expect
            .poll(async () => {
                return await vscode.evaluate(async (vscode) => {
                    return await vscode.env.clipboard.readText();
                });
            })
            .toContain('Review comment body');
    });

    test('Can reply with Ack, Done, and Reply & Resolve buttons', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', 'https://github.com/test-owner/test-repo.git');

        const graph: CommitDefinition[] = [
            { label: 'base', description: 'base' },
            {
                label: 'pr-commit',
                parents: ['base'],
                description: 'PR Commit',
                bookmarks: ['my-feature-branch'],
                files: {
                    'file.txt': 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\n',
                },
            },
        ];

        const commits = await buildGraph(repo, graph);

        github.registerPR('my-feature-branch', {
            id: 'pr_node_id_123',
            number: 42,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/test-owner/test-repo/pull/42',
            currentRevision: commits['pr-commit'].commitId,
            unresolvedComments: 1,
        });

        github.registerReviewThreads('pr_node_id_123', [
            {
                id: 'thread-1',
                isResolved: false,
                path: 'file.txt',
                line: 10,
                comments: [
                    {
                        id: 'c-1',
                        body: 'Review comment body',
                        createdAt: '2026-06-30T12:00:00Z',
                        author: { login: 'reviewer' },
                    },
                ],
            },
        ]);

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const row = await waitForLogCommitRow(page, 'PR Commit');
        const bubble = row.getByTitle('1 Unresolved Comment');
        await expect(bubble).toBeVisible();

        // Focus and fetch comments
        await bubble.click();

        // Wait for CommentsManager to parse and populate the threads
        await waitForCommentThreadsCount(vscode);

        // Open the file in the editor
        await openFileInEditor(vscode, page, 'file.txt', repo);

        // 1. Test "Ack" button
        let reviewWidget = await getReviewWidget(page, 'Review comment body');
        await replyWithAck(reviewWidget);

        // Wait for thread to be resolved & collapsed
        await waitForThreadState(vscode, 'resolved', 0);
        await expect(page.locator('.review-widget')).toBeHidden();

        // Scroll editor to top using keyboard
        await page.locator('.editor-instance .monaco-editor').first().click();
        await page.keyboard.press('Control+Home');

        // Expand thread to verify UI contains the reply
        await page.locator('.comment-range-glyph').first().click();
        reviewWidget = await getReviewWidget(page, 'Review comment body');
        await expect(reviewWidget).toContainText(ACK_REPLY_TEXT);

        // Unresolve the thread to test the next button
        await unresolveCommentThread(reviewWidget);

        // Wait for thread to be unresolved
        await waitForThreadState(vscode, 'unresolved', 1);

        // 2. Test "Done" button
        reviewWidget = await getReviewWidget(page, 'Review comment body');
        await replyWithDone(reviewWidget);

        // Wait for thread to be resolved & collapsed
        await waitForThreadState(vscode, 'resolved', 0);
        await expect(page.locator('.review-widget')).toBeHidden();

        // Scroll editor to top using keyboard
        await page.locator('.editor-instance .monaco-editor').first().click();
        await page.keyboard.press('Control+Home');

        // Expand thread to verify UI contains the reply
        await page.locator('.comment-range-glyph').first().click();
        reviewWidget = await getReviewWidget(page, 'Review comment body');
        await expect(reviewWidget).toContainText(DONE_REPLY_TEXT);

        // Unresolve the thread to test the next button
        await unresolveCommentThread(reviewWidget);

        // Wait for thread to be unresolved
        await waitForThreadState(vscode, 'unresolved', 1);

        // 3. Test "Reply & Resolve" button
        reviewWidget = await getReviewWidget(page, 'Review comment body');
        await replyAndResolve(page, reviewWidget, 'My custom reply and resolve');

        // Wait for thread to be resolved & collapsed
        await waitForThreadState(vscode, 'resolved', 0);
        await expect(page.locator('.review-widget')).toBeHidden();

        // Scroll editor to top using keyboard
        await page.locator('.editor-instance .monaco-editor').first().click();
        await page.keyboard.press('Control+Home');

        // Expand thread to verify UI contains the reply
        await page.locator('.comment-range-glyph').first().click();
        reviewWidget = await getReviewWidget(page, 'Review comment body');
        await expect(reviewWidget).toContainText('My custom reply and resolve');
    });

    test('Uploads stacked commits and displays all PR badges in JJ Log', async ({ vscode }) => {
        github.defaultBranch = 'base';
        const remoteRepo = new TestRepo();
        remoteRepo.init();

        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', remoteRepo.path);
        repo.addRemote('origin-github', 'https://github.com/test-owner/test-repo.git');
        repo.config('remotes.origin.auto-track-bookmarks', '"*"');
        repo.config('git.push', '"origin"');

        // Create base commit on remote so immutable base exists
        repo.describe('base commit');
        repo.bookmark('base', '@');
        repo.gitPush('base');
        remoteRepo.gitImport();
        repo.config('revset-aliases."trunk()"', '"base@origin"');

        const graph: CommitDefinition[] = [
            {
                label: 'stack-1',
                parents: ['base'],
                description: 'Stack Commit 1',
                bookmarks: ['stack-bm-1'],
            },
            {
                label: 'stack-2',
                parents: ['stack-1'],
                description: 'Stack Commit 2',
                bookmarks: ['stack-bm-2'],
                isCurrentWorkingCopy: true,
            },
        ];
        await buildGraph(repo, graph);

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const row1 = await waitForLogCommitRow(page, 'Stack Commit 1');
        const row2 = await waitForLogCommitRow(page, 'Stack Commit 2');

        // Trigger stacked upload
        await vscode.executeCommand('jj-view.uploadStack');

        // Verify git refs were pushed to remote repo
        expect(remoteRepo.hasGitRef('refs/heads/stack-bm-1')).toBe(true);
        expect(remoteRepo.hasGitRef('refs/heads/stack-bm-2')).toBe(true);

        // Verify PR badges appear on both commits
        await expectBadgeLink(row1, 'PR #100', 'https://github.com/test-owner/test-repo/pull/100');
        await expectBadgeLink(row2, 'PR #101', 'https://github.com/test-owner/test-repo/pull/101');
    });

    test('Uploads stacked commits via regular upload when alwaysUploadStack is enabled', async ({ vscode }) => {
        github.defaultBranch = 'base';
        const remoteRepo = new TestRepo();
        remoteRepo.init();

        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', remoteRepo.path);
        repo.addRemote('origin-github', 'https://github.com/test-owner/test-repo.git');
        repo.config('remotes.origin.auto-track-bookmarks', '"*"');
        repo.config('git.push', '"origin"');

        repo.describe('base commit');
        repo.bookmark('base', '@');
        repo.gitPush('base');
        remoteRepo.gitImport();
        repo.config('revset-aliases."trunk()"', '"base@origin"');

        const graph: CommitDefinition[] = [
            {
                label: 'stack-1',
                parents: ['base'],
                description: 'Always Stack Commit 1',
                bookmarks: ['always-bm-1'],
            },
            {
                label: 'stack-2',
                parents: ['stack-1'],
                description: 'Always Stack Commit 2',
                bookmarks: ['always-bm-2'],
                isCurrentWorkingCopy: true,
            },
        ];
        await buildGraph(repo, graph);

        const { page } = await vscode.openWorkspace(
            repo,
            {
                'jj-view.codeForge.provider': 'github',
                'jj-view.alwaysUploadStack': true,
            },
            {
                JJ_VIEW_GITHUB_API_URL: github.url,
                JJ_VIEW_GITHUB_TOKEN: 'test-token',
            },
        );

        await focusJJLog(page);

        const row1 = await waitForLogCommitRow(page, 'Always Stack Commit 1');
        const row2 = await waitForLogCommitRow(page, 'Always Stack Commit 2');

        // Regular upload command (not uploadStack) should upload the whole stack
        await vscode.executeCommand('jj-view.upload');

        expect(remoteRepo.hasGitRef('refs/heads/always-bm-1')).toBe(true);
        expect(remoteRepo.hasGitRef('refs/heads/always-bm-2')).toBe(true);

        await expectBadgeLink(row1, 'PR #100', 'https://github.com/test-owner/test-repo/pull/100');
        await expectBadgeLink(row2, 'PR #101', 'https://github.com/test-owner/test-repo/pull/101');
    });

    test('Detects GitHub Enterprise PRs via jj-view.github.host and authenticates with PAT', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();
        repo.addRemote('origin', `${github.url}/test-owner/test-repo.git`);

        const graph: CommitDefinition[] = [
            { label: 'base', description: 'base' },
            { label: 'ghe-commit', parents: ['base'], description: 'GHE PR Commit', bookmarks: ['ghe-branch'] },
        ];
        const commits = await buildGraph(repo, graph);

        github.registerPR('ghe-branch', {
            id: 'ghe_pr_node_1',
            number: 88,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            url: `${github.url}/test-owner/test-repo/pull/88`,
            currentRevision: commits['ghe-commit'].commitId,
            unresolvedComments: 2,
        });

        const { page } = await vscode.openWorkspace(repo, {
            'jj-view.codeForge.provider': 'github',
            'jj-view.github.host': github.url,
        });

        await focusSCM(page);
        const manageAuthButton = page.getByRole('button', { name: 'Manage Code Forge Authentication' }).first();
        await expect(manageAuthButton).toBeVisible({ timeout: 15000 });
        await manageAuthButton.click();

        const quickPick = locateQuickInputWidget(page).filter({ visible: true });
        await expect(locateQuickInputItem(page, 'Configure GitHub Enterprise OAuth URI')).toBeVisible();
        await expect(locateQuickInputItem(page, 'Sign In (OAuth)')).not.toBeVisible();

        await pickQuickPickItem(page, /Enter Personal Access Token/);
        const input = await waitForQuickInput(page);
        await input.focus();
        await input.fill('ghp_ghe_e2e_token');
        await input.press('Enter');
        await expect(quickPick).not.toBeVisible();

        await focusJJLog(page);
        const row = await waitForLogCommitRow(page, 'GHE PR Commit');
        await expectBadgeLink(row, 'PR #88', `${github.url}/test-owner/test-repo/pull/88`);
        await expect(row.getByTitle('2 Unresolved Comments')).toBeVisible();
        expect(github.requests.some((req) => req.url === '/api/graphql')).toBe(true);
    });
});
