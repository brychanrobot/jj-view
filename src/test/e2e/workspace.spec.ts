/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ElectronApplication, expect, type Page } from '@playwright/test';
import { buildGraph, TestRepo } from '../test-repo';
import {
    clickLogTitleButton,
    clickNotificationButton,
    expectWindowTitle,
    focusJJLog,
    getLogWebview,
    rightClickAndSelect,
    test,
    waitForLogPill,
    waitForQuickInput,
} from './e2e-helpers';

interface WaitForNewWindowOptions {
    app: ElectronApplication;
    action: () => Promise<void>;
    errorMessage?: string;
}

async function waitForNewWindow({
    app,
    action,
    errorMessage = 'Failed to open new workspace window',
}: WaitForNewWindowOptions): Promise<Page> {
    let newPage: Page | undefined;
    await expect(async () => {
        const [window] = await Promise.all([app.waitForEvent('window', { timeout: 8000 }), action()]);
        newPage = window;
    }, errorMessage).toPass({ timeout: 25000 });

    if (!newPage) {
        throw new Error('New workspace window was not captured');
    }
    return newPage;
}

interface WithNewWindowOptions<T> {
    app: ElectronApplication;
    action: () => Promise<void>;
    callback: (newPage: Page) => Promise<T>;
    errorMessage?: string;
}

async function withNewWindow<T>({
    app,
    action,
    callback,
    errorMessage = 'Failed to open new workspace window',
}: WithNewWindowOptions<T>): Promise<T> {
    const newPage = await waitForNewWindow({ app, action, errorMessage });
    try {
        return await callback(newPage);
    } finally {
        await newPage.close().catch(() => {});
    }
}

test.describe('Workspace Management E2E', () => {
    test('Shows workspace labels for multiple workspaces', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();

        // Setup a repo with two commits
        const nodes = await buildGraph(repo, [
            { label: 'base', description: 'base commit' },
            { label: 'other', description: 'other commit' },
        ]);

        const baseId = nodes.base.changeId;
        const otherId = nodes.other.changeId;

        const workspaceName = 'repo2';
        repo.workspaceAdd(workspaceName, baseId);

        const { page } = await vscode.openWorkspace(repo);

        await focusJJLog(page);
        const webview = await getLogWebview(page);

        // The default workspace label is 'default@'
        await waitForLogPill(page, 'default@', 'workspace');

        // The secondary workspace label should match our workspace name
        await waitForLogPill(page, workspaceName, 'workspace');

        // 'default@' should be on the 'other' commit
        const otherRow = webview.locator(`[data-change-id="${otherId}"]`);
        await expect(otherRow.locator('.bookmark-pill', { hasText: 'default@' })).toBeVisible();

        // 'repo2@' should be on its own working copy (created by workspace add)
        const repo2Pill = webview.locator('.bookmark-pill', { hasText: new RegExp(`${workspaceName}.*@`) });
        await expect(repo2Pill).toBeVisible();
    });

    test('Add Workspace via title bar action', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();

        // Use a unique name to avoid any potential (though unlikely) collisions
        const workspaceName = `ws-${Date.now()}`;

        // Enable notifications for this test so we can click "Open Workspace"
        const { app, page } = await vscode.openWorkspace(repo, {}, {}, /* showNotifications= */ true);

        await focusJJLog(page);

        // Wait for the log webview to finish its initial render so iframe focus setup cannot
        // blur-cancel the QuickInput opened by "Add Workspace".
        const webview = await getLogWebview(page);
        await expect(webview.locator('.commit-row').first()).toBeVisible({ timeout: 15000 });

        let lastListWorkspacesError: unknown;
        const hasWorkspace = (): boolean => {
            try {
                // Append a newline per working copy because jj log concatenates template output across commits.
                const output = repo.getLog('all()', 'working_copies.map(|w| w.name() ++ "\\n").join("")');
                lastListWorkspacesError = undefined;
                return output
                    .split('\n')
                    .map((line) => line.trim())
                    .includes(workspaceName);
            } catch (err: unknown) {
                lastListWorkspacesError = err;
                return false;
            }
        };

        // 1. Click Add Workspace and input name
        await expect(async () => {
            if (hasWorkspace()) {
                return;
            }
            await clickLogTitleButton(page, 'Add Workspace');
            const input = await waitForQuickInput(page, 5000);
            await input.focus();
            await input.fill(workspaceName, { timeout: 2000 });
            await expect(input).toHaveValue(workspaceName, { timeout: 2000 });
            await expect(page.locator('.quick-input-widget .monaco-progress-container.active')).toBeHidden({
                timeout: 3000,
            });
            await input.press('Enter');
            await expect(input).toBeHidden({ timeout: 5000 });
            await expect
                .poll(
                    hasWorkspace,
                    lastListWorkspacesError instanceof Error
                        ? {
                              timeout: 10000,
                              message: `Workspace "${workspaceName}" not found (last jj error: ${lastListWorkspacesError.message})`,
                          }
                        : { timeout: 10000 },
                )
                .toBe(true);
        }, 'Failed to add workspace via title bar').toPass({ timeout: 30000 });

        // 3. Verify workspace pill appears in webview
        await waitForLogPill(page, workspaceName, 'workspace');

        // 4. Click "Open Workspace" in the notification and verify a new window opens
        await withNewWindow({
            app,
            action: () => clickNotificationButton(page, 'Open Workspace'),
            callback: async (newPage) => {
                // Wait for workbench to load in new window
                await expect(newPage.locator('.monaco-workbench')).toBeVisible({ timeout: 15000 });

                // Window title should contain the folder name
                await expectWindowTitle(newPage, workspaceName);
            },
            errorMessage: 'Failed to open new workspace window',
        });

        // 5. Verify in jj
        const workspaces = repo.getLog('all()', 'working_copies.map(|w| w.name()).join("\\n")');
        expect(workspaces).toContain(workspaceName);
    });

    test('Forget and Delete Workspace via context menu', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();

        const forgetWs = 'forget-me';
        const deleteWs = 'delete-me';

        // Add both workspaces info the .workspaces directory to match extension default
        const workspacesRelativeDir = '.workspaces';
        repo.workspaceAdd(path.join(workspacesRelativeDir, forgetWs));
        repo.workspaceAdd(path.join(workspacesRelativeDir, deleteWs));

        const forgetWsPath = path.resolve(repo.path, workspacesRelativeDir, forgetWs);
        const deleteWsPath = path.resolve(repo.path, workspacesRelativeDir, deleteWs);

        const { page } = await vscode.openWorkspace(repo, {}, {}, /* showNotifications= */ true);

        await focusJJLog(page);

        // 1. Forget Workspace
        const forgetPill = await waitForLogPill(page, forgetWs, 'workspace');

        await rightClickAndSelect(page, forgetPill, 'Forget Workspace');

        // Confirm warning dialog
        const forgetBtn = page.getByRole('button', { name: 'Yes, Forget Workspace' });
        await expect(forgetBtn, 'Forget confirmation button should be visible').toBeVisible({ timeout: 5000 });
        await forgetBtn.click();

        await expect(async () => {
            const webview = await getLogWebview(page, 300);
            await expect(webview.locator('.bookmark-pill', { hasText: forgetWs })).not.toBeVisible({
                timeout: 500,
            });
        }).toPass({ timeout: 15000 });

        const stillExists = fs.existsSync(forgetWsPath);
        expect(stillExists, `Directory ${forgetWsPath} should still exist after forget`).toBe(true);

        // 2. Delete Workspace
        const deletePill = await waitForLogPill(page, deleteWs, 'workspace');

        await rightClickAndSelect(page, deletePill, 'Delete Workspace Directory');

        // Confirm warning dialog
        const deleteBtn = page.getByRole('button', { name: 'Yes, Delete Workspace' });
        await expect(deleteBtn, 'Delete confirmation button should be visible').toBeVisible({ timeout: 5000 });
        await deleteBtn.click();

        await expect(async () => {
            const webview = await getLogWebview(page, 300);
            await expect(webview.locator('.bookmark-pill', { hasText: deleteWs })).not.toBeVisible({
                timeout: 500,
            });
        }).toPass({ timeout: 15000 });

        const gone = !fs.existsSync(deleteWsPath);
        expect(gone, `Directory ${deleteWsPath} should be removed after delete`).toBe(true);
    });

    test('Open Workspace in Current Window via context menu', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();

        const openWs = 'open-curr-ws';
        const workspacesRelativeDir = '.workspaces';
        repo.workspaceAdd(path.join(workspacesRelativeDir, openWs));

        const { page } = await vscode.openWorkspace(repo);

        await focusJJLog(page);

        const openPill = await waitForLogPill(page, openWs, 'workspace');

        await rightClickAndSelect(page, openPill, 'Open in Current Window');

        await expectWindowTitle(page, openWs);
        vscode.requestReset();
    });

    test('Open Workspace in New Window via context menu', async ({ vscode }) => {
        const repo = new TestRepo();
        repo.init();

        const openWs = 'open-new-ws';
        const workspacesRelativeDir = '.workspaces';
        repo.workspaceAdd(path.join(workspacesRelativeDir, openWs));

        const { app, page } = await vscode.openWorkspace(repo, {}, {}, /* showNotifications= */ true);

        await focusJJLog(page);

        const openPill = await waitForLogPill(page, openWs, 'workspace');

        try {
            await withNewWindow({
                app,
                action: () => rightClickAndSelect(page, openPill, 'Open in New Window'),
                callback: async (newPage) => {
                    await expect(newPage.locator('.monaco-workbench')).toBeVisible({ timeout: 15000 });

                    await expectWindowTitle(newPage, openWs);
                },
                errorMessage: 'Failed to open workspace in new window via context menu',
            });
        } finally {
            vscode.requestReset();
        }
    });
});
