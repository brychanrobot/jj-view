/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, type Page } from '@playwright/test';
import { buildGraph, type CommitId, TestRepo } from '../test-repo';
import {
    expectSettingsOpen,
    focusJJLog,
    getDetailsWebview,
    getLogWebview,
    redo,
    save,
    test,
    undo,
    waitForLogCommitRow,
    waitForTab,
} from './e2e-helpers';

test.describe('Commit Details E2E', () => {
    let repo: TestRepo;
    let nodes: Record<string, CommitId>;
    let page: Page;

    test.beforeEach(async () => {
        repo = new TestRepo();
        repo.init();

        nodes = await buildGraph(repo, [
            {
                label: 'initial',
                description: 'initial setup',
                files: { 'f.txt': 'base content', 'g.txt': 'other content' },
            },
            {
                label: 'feature',
                parents: ['initial'],
                description: 'add feature',
                files: { 'f.txt': 'modified content' },
            },
            {
                label: 'empty-commit',
                parents: ['initial'],
                description: 'empty and tagged',
                tags: ['test-e2e-tag'],
            },
            {
                label: 'conflict-1',
                parents: ['initial'],
                files: { 'f.txt': 'conflict 1' },
            },
            {
                label: 'conflict-2',
                parents: ['initial'],
                files: { 'f.txt': 'conflict 2' },
            },
            {
                label: 'conflicted-commit',
                parents: ['conflict-1', 'conflict-2'],
                description: 'conflicted commit',
            },
        ]);
    });

    test.afterEach(async () => {
        // Leave repo cleanup to TestRepo's process exit handler because test.afterEach runs
        // before the worker-scoped vscode fixture's cleanupAfterTest closes Watchman watchers.
    });

    test.describe('Default Settings', () => {
        test.beforeEach(async ({ vscode }) => {
            const setup = await vscode.openWorkspace(repo, {}, {}, true);
            page = setup.page;

            await focusJJLog(page);
        });

        test('Opens with correct ID, description, and file list', async () => {
            const initialRow = await waitForLogCommitRow(page, 'initial setup');

            // Click the commit to open details panel
            await initialRow.click();

            // Wait for the details panel tab to appear
            const shortId = nodes.initial.changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            // Find the details webview
            const details = await getDetailsWebview(page);

            // Verify change ID is displayed in full (32 chars)
            const changeIdDiv = details
                .locator('div')
                .filter({ has: details.getByText('Change:', { exact: true }) })
                .last();
            const changeIdSpan = changeIdDiv.locator('span[title]').first();
            const idText = await changeIdSpan.textContent();
            expect(idText).toContain(nodes.initial.changeId);
            expect(nodes.initial.changeId.length).toBe(32);

            // Verify description is shown in the textarea (ignore trailing newlines)
            const textarea = details.locator('textarea');
            await expect(textarea).toHaveValue(/initial setup/);

            // Verify file list shows the correct files
            // 'initial' commit has f.txt (added) and g.txt (added)
            await expect(details.locator('text=f.txt')).toBeVisible();
            await expect(details.locator('text=g.txt')).toBeVisible();

            // Verify the "Changed Files" count label
            await expect(details.locator('text=Changed Files (2)')).toBeVisible();
        });

        test('Marks the conflicted file in the file list with conflict sides and warning icon', async () => {
            const conflictedRow = await waitForLogCommitRow(page, 'conflicted commit');
            await conflictedRow.click();

            const shortId = nodes['conflicted-commit'].changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            const details = await getDetailsWebview(page);
            const conflictedFileRow = details.locator('.file-row', { hasText: 'f.txt' });
            await expect(conflictedFileRow).toHaveCount(1);
            await expect(conflictedFileRow).toBeVisible();

            // Verify the warning icon with tooltip inside the specific file row
            const conflictIcon = conflictedFileRow.locator('.file-icon.codicon-warning');
            await expect(conflictIcon).toBeVisible();
            await expect(conflictIcon).toHaveAttribute('title', '2-way conflict');

            // Verify the conflicted status badge inside the specific file row
            const conflictBadge = conflictedFileRow.locator('.file-status-badge.status-conflicted');
            await expect(conflictBadge).toBeVisible();
            await expect(conflictBadge).toHaveText('2-way conflict');
        });

        test('Save description via button', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');

            // Click to open details
            await featureRow.click();

            const shortId = nodes.feature.changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            const details = await getDetailsWebview(page);

            // the button initially says "Saved" and is disabled
            const saveButton = details.locator('button', { hasText: /^Saved/ });
            await expect(saveButton).toBeDisabled();

            // Edit the description
            const textarea = details.locator('textarea');
            await textarea.fill('updated feature description');

            // Verify dirty indicator logic
            const saveChangesButton = details.locator('button', { hasText: /Save Changes|Saved/ });
            await expect(saveChangesButton).toBeEnabled();
            await expect(page.locator('.tab', { hasText: new RegExp(`^Commit: ${shortId}`) })).toHaveClass(/dirty/);

            // Click Save
            await saveChangesButton.click();

            // Verify the Save button is disabled (via our Webview state checking it's clean)
            await expect(saveChangesButton).toBeDisabled({ timeout: 15000 });

            // Verify the description was saved in the repo
            await expect(async () => {
                const desc = repo.getDescription(nodes.feature.changeId);
                expect(desc).toBe('updated feature description');
            }).toPass({ timeout: 10000 });
        });

        test('Save description via Ctrl+S', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');

            // Click to open details
            await featureRow.click();

            const shortId = nodes.feature.changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            const details = await getDetailsWebview(page);

            const saveButton = details.locator('button', { hasText: /^Saved/ });
            await expect(saveButton).toBeDisabled({ timeout: 15000 });

            // Edit the description
            const textarea = details.locator('textarea');
            await expect(textarea).toHaveValue('add feature', { timeout: 15000 });
            await textarea.fill('saved via keyboard');

            // Verify dirty state
            await expect(page.locator('.tab', { hasText: new RegExp(`^Commit: ${shortId}`) })).toHaveClass(/dirty/);

            // Focus the textarea and press Save
            await textarea.focus();
            await save(page);

            // Verify the Save button is disabled (via our Webview state checking it's clean)
            const saveChangesButton = details.locator('button', { hasText: /Save Changes|Saved/ });
            await expect(saveChangesButton).toBeDisabled({ timeout: 15000 });

            // Verify the description was saved in the repo
            await expect(async () => {
                const desc = repo.getDescription(nodes.feature.changeId);
                expect(desc).toBe('saved via keyboard');
            }).toPass({ timeout: 10000 });
        });

        test('Dirty indicator works when starting from an empty message', async () => {
            // Create a new empty commit using the CLI directly
            repo.new([nodes.initial.changeId]);
            const newCommitId = repo.getChangeId('@');

            // Refresh the webview by focusing it to pick up graph updates
            await focusJJLog(page);

            // The new commit should be visible and have (no description)
            const emptyRow = await waitForLogCommitRow(page, { changeId: newCommitId });
            await expect(emptyRow).toContainText('(no description)');

            // Click to open details
            await expect(emptyRow).toBeVisible({ timeout: 15000 });
            await emptyRow.click();

            const shortId = newCommitId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            const details = await getDetailsWebview(page);

            // Edit the description
            const textarea = details.locator('textarea');
            await expect(textarea).toHaveValue('');

            await textarea.fill('brand new message');

            // Verify dirty state
            await expect(page.locator('.tab', { hasText: new RegExp(`^Commit: ${shortId}`) })).toHaveClass(/dirty/);
            const saveChangesButton = details.locator('button', { hasText: /Save Changes/ });
            await expect(saveChangesButton).toBeEnabled();

            // Click Save
            await saveChangesButton.click();

            // Verify the Save button is disabled (via our Webview state checking it's clean)
            await expect(details.locator('button', { hasText: 'Saved' })).toBeDisabled({ timeout: 15000 });
            await expect(page.locator('.tab', { hasText: new RegExp(`^Commit: ${shortId}`) })).not.toHaveClass(/dirty/);

            // Verify the description was saved in the repo
            await expect(async () => {
                const desc = repo.getDescription(newCommitId);
                expect(desc).toBe('brand new message');
            }).toPass({ timeout: 10000 });
        });

        test('Open file diff from file list', async () => {
            const initialRow = await waitForLogCommitRow(page, 'initial setup');

            // Click to open details
            await initialRow.click();

            const shortId = nodes.initial.changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            // Click on a file in the list to open a diff. Guard against OOPIF suspension hanging
            // Playwright's click round-trip when the diff tab covers the details webview immediately.
            const diffTab = page.getByRole('tab', { name: /f\.txt/ }).first();
            let lastDiffClickError: unknown;
            await expect(async () => {
                if (!(await diffTab.isVisible())) {
                    const currentDetails = await getDetailsWebview(page);
                    const fileRow = currentDetails.locator('.file-row', { hasText: 'f.txt' }).first();
                    await expect(fileRow).toBeVisible({ timeout: 2000 });
                    try {
                        await fileRow.click({ timeout: 3000 });
                        lastDiffClickError = undefined;
                    } catch (err: unknown) {
                        lastDiffClickError = err;
                    }
                }
                await expect(
                    diffTab,
                    lastDiffClickError instanceof Error
                        ? `Diff tab did not open (last click error: ${lastDiffClickError.message})`
                        : 'Diff tab did not open',
                ).toBeVisible({ timeout: 3000 });
            }, 'Failed to open file diff tab from commit details file list').toPass({ timeout: 15000 });
        });

        test('Open Multi-File Diff from button', async () => {
            const initialRow = await waitForLogCommitRow(page, 'initial setup');

            // Click to open details
            await initialRow.click();

            const shortId = nodes.initial.changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            // Click the Multi-file Diff button. Guard against OOPIF suspension hanging the click
            // once the multi-file diff tab opens in the same editor group.
            const multiDiffTab = page.getByRole('tab', { name: new RegExp(`^${shortId}`) }).first();
            let lastMultiDiffClickError: unknown;
            await expect(async () => {
                if (!(await multiDiffTab.isVisible())) {
                    const currentDetails = await getDetailsWebview(page);
                    const multiDiffButton = currentDetails.locator('button', { hasText: 'Multi-file Diff' });
                    await expect(multiDiffButton).toBeVisible({ timeout: 2000 });
                    try {
                        await multiDiffButton.click({ timeout: 3000 });
                        lastMultiDiffClickError = undefined;
                    } catch (err: unknown) {
                        lastMultiDiffClickError = err;
                    }
                }
                await expect(
                    multiDiffTab,
                    lastMultiDiffClickError instanceof Error
                        ? `Multi-file diff tab did not open (last click error: ${lastMultiDiffClickError.message})`
                        : 'Multi-file diff tab did not open',
                ).toBeVisible({ timeout: 3000 });
            }, 'Failed to open multi-file diff tab from commit details').toPass({ timeout: 15000 });
        });

        test('Panel updates when clicking different commit', async () => {
            // Open details for 'initial'
            const initialRow = await waitForLogCommitRow(page, 'initial setup');
            await initialRow.click();
            const shortId1 = nodes.initial.changeId.substring(0, 3);
            await waitForTab(page, new RegExp(`^Commit: ${shortId1}`));

            const details = await getDetailsWebview(page);
            await expect(details.locator('textarea')).toHaveValue(/initial setup/);

            // Now click 'feature' — panel should update in-place (same webview, new content)
            // Need to focus the JJ Log webview again first
            await focusJJLog(page);
            // Re-get the webview after focus since frames can be invalidated
            const webview2 = await getLogWebview(page);
            const featureRow = webview2.locator('.commit-row', { hasText: 'add feature' });
            await featureRow.click();
            const shortId2 = nodes.feature.changeId.substring(0, 3);
            await waitForTab(page, new RegExp(`^Commit: ${shortId2}`));

            // The panel is reused — wait for the textarea content to update within the SAME frame
            await expect(async () => {
                const detailsFrame = await getDetailsWebview(page);
                await expect(detailsFrame.locator('textarea')).toHaveValue(/add feature/, { timeout: 2000 });
            }).toPass({ timeout: 15000 });
        });

        test('Panel auto-updates when commit description is changed externally', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');

            // Click to open details
            await featureRow.click();

            const shortId = nodes.feature.changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            const details = await getDetailsWebview(page);

            // Verify description is shown in the textarea
            const textarea = details.locator('textarea');
            await expect(textarea).toHaveValue(/add feature/);

            // Change the description externally using jj CLI
            repo.describe('externally updated description', nodes.feature.changeId);

            // Verify the details panel updates automatically (eventually, as file watcher triggers refresh)
            // Wait up to 15s since file-watchers and graph rebuilds can take a moment
            await expect(textarea).toHaveValue(/externally updated description/, { timeout: 15000 });
        });

        test('Panel auto-closes when commit is abandoned', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');

            // Click to open details
            await featureRow.click();

            const shortId = nodes.feature.changeId.substring(0, 3);
            const tabLocator = page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) });

            await expect(tabLocator).toBeVisible({
                timeout: 15000,
            });

            // Wait for the webview to load and render the content to ensure
            // the custom editor is fully resolved and registered in the provider's panels map.
            const details = await getDetailsWebview(page);
            await expect(details.locator('textarea')).toHaveValue(/add feature/);

            // Abandon the commit externally
            repo.abandon(nodes.feature.changeId);

            // Verify the details panel closes automatically
            await expect(tabLocator).toBeHidden({ timeout: 15000 });
        });

        test('Format Body button rewraps text while preserving title separation', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');

            // Click to open details
            await featureRow.click();

            const details = await getDetailsWebview(page);
            const textarea = details.locator('textarea');

            // Input a long body line separated by a newline
            const longText =
                'This is a very long text that will definitely exceed the standard seventy-two character limit that is expected of most commit bodies.';
            const originalDesc = `Feature Title\n\n${longText}`;
            await textarea.fill(originalDesc);

            // Click the Format Body button
            const formatButton = details.locator('button', { hasText: 'Format Body' });
            await formatButton.click();

            // Check if the textarea content got wrapped
            const newValue = await textarea.inputValue();
            expect(newValue).not.toBe(originalDesc);
            expect(newValue).toContain(
                'Feature Title\n\nThis is a very long text that will definitely exceed the standard',
            );
            expect(newValue.split('\n').length).toBeGreaterThan(3); // Should be wrapped onto 3rd and 4th lines
        });

        test('Settings gear opens VS Code settings for jj-view.commit', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');

            // Click to open details
            await featureRow.click();
            const details = await getDetailsWebview(page);

            // Click the gear icon link, retrying if the Settings editor does not open
            const settingsLink = details.locator('a[title="Configure width rulers"]');
            await expect(async () => {
                const box = await settingsLink.boundingBox();
                expect(box).not.toBeNull();
                expect(box?.width).toBeGreaterThan(0);
                expect(box?.height).toBeGreaterThan(0);
            }).toPass({ timeout: 5000 });

            await expect(async () => {
                await settingsLink.click();
                await expect(page.locator('.settings-editor')).toBeVisible({ timeout: 2000 });
            }).toPass({ timeout: 10000 });

            // The VS Code Settings tab should open
            const titleItem = await expectSettingsOpen(page, 'Title Width Ruler');
            await expect(titleItem.locator('input')).toHaveValue('50');

            const bodyItem = await expectSettingsOpen(page, 'Body Width Ruler');
            await expect(bodyItem.locator('input')).toHaveValue('72');
        });

        test('Displays pills and person info correctly', async ({ vscode }) => {
            // Configure 'initial' to be immutable using its exact commit ID
            repo.config('revset-aliases."immutable_heads()"', `commit_id("${nodes.initial.commitId}")`);

            await vscode.executeCommand('jj-view.refresh');

            // Refresh the webview by focusing it to pick up graph updates
            await focusJJLog(page);

            // 1. Check Empty and Tag pill, Author, Committer
            // Use a robust retry loop to find the row, re-fetching the webview frame if it reloads.
            const emptyRow = await waitForLogCommitRow(page, 'empty and tagged', repo);
            await emptyRow.click();

            const details1 = await getDetailsWebview(page);

            await expect(details1.getByText('Empty', { exact: true })).toBeVisible();
            await expect(details1.getByText('test-e2e-tag', { exact: true })).toBeVisible();

            // Check Author and Committer info are rendered
            await expect(details1.getByText('Author:', { exact: true })).toBeVisible();
            await expect(details1.getByText('Committer:', { exact: true })).toBeVisible();
            await expect(details1.locator('strong', { hasText: 'Test User' })).toHaveCount(2);
            await expect(details1.locator('span', { hasText: '<test@example.com>' })).toHaveCount(2);

            // 3. Check Immutable pill
            // Click another commit then click back to force the panel to fetch the latest state
            const featureRow = await waitForLogCommitRow(page, 'add feature');
            await featureRow.click();

            await focusJJLog(page);

            const initialRow = await waitForLogCommitRow(page, 'initial setup');
            // Click once to open the panel
            await initialRow.click();

            await expect(async () => {
                // Fetch the details frame dynamically because it may detach and recreate if the extension
                // reloads the webview during a background refresh
                const frame = await getDetailsWebview(page);
                await expect(frame.getByTitle('This commit cannot be modified')).toBeVisible({ timeout: 1000 });
            }).toPass({ timeout: 20000 });
        });

        test('Prompts to save when closing a dirty details panel', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');

            // Click to open details
            await featureRow.click();

            const shortId = nodes.feature.changeId.substring(0, 3);
            const tabLocator = page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) });
            await expect(tabLocator).toBeVisible({ timeout: 15000 });

            const details = await getDetailsWebview(page);
            const textarea = details.locator('textarea');
            await textarea.fill('updated via test before close');

            // Verify dirty indicator logic to make sure the state is registered
            const saveChangesButton = details.locator('button', { hasText: /Save Changes \((⌘|Ctrl\+)S\)/ });
            await expect(saveChangesButton).toBeEnabled();
            await expect(page.locator('.tab', { hasText: new RegExp(`^Commit: ${shortId}`) })).toHaveClass(/dirty/);

            // Close the tab using the tab close button
            const tabCloseButton = tabLocator.getByRole('button', { name: 'Close' });
            await tabCloseButton.click();

            // Wait for the native VS Code dialog (which is now rendered as custom HTML by our settings)
            const dialog = page.locator('.monaco-dialog-box');
            await expect(dialog).toBeVisible({ timeout: 5000 });

            // Click "Save"
            const saveDialogButton = dialog.getByRole('button', { name: 'Save', exact: true });
            await saveDialogButton.click();

            // Verify the description was saved in the repo
            await expect(async () => {
                const desc = repo.getDescription(nodes.feature.changeId);
                expect(desc).toBe('updated via test before close');
            }).toPass({ timeout: 10000 });

            // Verify the node is no longer selected in the graph
            const updatedFeatureRow = await waitForLogCommitRow(page, 'updated via test before close');
            await expect(updatedFeatureRow).toHaveAttribute('aria-selected', 'false', { timeout: 10000 });
        });

        test('Hides buttons and disables editor for immutable commits', async ({ vscode }) => {
            // Configure 'initial' to be immutable
            repo.config('revset-aliases."immutable_heads()"', `commit_id("${nodes.initial.commitId}")`);
            await vscode.executeCommand('jj-view.refresh');
            await focusJJLog(page);

            const initialRow = await waitForLogCommitRow(page, 'initial setup');

            // Click to open details
            await initialRow.click();
            const shortId = nodes.initial.changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            const details = await getDetailsWebview(page);

            // Verify textarea is disabled
            const textarea = details.locator('textarea');
            await expect(textarea).toBeDisabled();

            // Verify buttons are hidden
            const saveChangesButton = details.locator('button', { hasText: /Save Changes|Saved/ });
            await expect(saveChangesButton).toBeHidden();

            const formatButton = details.locator('button', { hasText: 'Format Body' });
            await expect(formatButton).toBeHidden();
        });

        test('Undo/Redo integration with VS Code', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');
            await featureRow.click();

            const shortId = nodes.feature.changeId.substring(0, 3);
            const tabLocator = page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) });
            await expect(tabLocator).toBeVisible({ timeout: 15000 });

            const details = await getDetailsWebview(page);
            const textarea = details.locator('textarea');

            // Stage 1: First edit
            await textarea.focus();
            await page.keyboard.press('End');
            await page.keyboard.type(' first');
            // Wait for debounce (200ms) plus buffer to ensure VS Code registers the edit as a separate undo stack entry.
            await page.waitForTimeout(500);
            await expect(tabLocator).toHaveClass(/dirty/);
            await expect(textarea).toHaveValue('add feature first');

            // Stage 2: Second edit
            await page.keyboard.type(' second');
            // Wait for debounce to ensure the second edit is also flushed as a separate undo entry.
            await page.waitForTimeout(500);
            await expect(textarea).toHaveValue('add feature first second');

            // Stage 3: Undo once
            await undo(page);
            await expect(textarea).toHaveValue('add feature first');
            await expect(tabLocator).toHaveClass(/dirty/);

            // Stage 4: Undo again
            await undo(page);
            await expect(textarea).toHaveValue('add feature');
            // It should no longer be dirty because we are back to persisted state (and VS Code knows this sequence)
            await expect(tabLocator).not.toHaveClass(/dirty/);

            // Stage 5: Redo
            await redo(page);
            await expect(textarea).toHaveValue('add feature first');
            await expect(tabLocator).toHaveClass(/dirty/);
        });

        test('Stealth Save: Dirty state clears when manually returning to original state', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');
            await featureRow.click();

            const shortId = nodes.feature.changeId.substring(0, 3);
            const tabLocator = page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) });
            await expect(tabLocator).toBeVisible({ timeout: 15000 });

            const details = await getDetailsWebview(page);
            const textarea = details.locator('textarea');

            // 1. Make an edit to make it dirty
            await textarea.fill('add feature (edited)');
            // Wait for debounce and dirty indicator
            await expect(async () => {
                await expect(tabLocator).toHaveClass(/dirty/);
            }).toPass({ timeout: 5000 });

            // 2. Manually revert the change to the original text
            await textarea.fill('add feature');

            // 3. Verify it clears within the debounce window
            await expect(async () => {
                await expect(tabLocator).not.toHaveClass(/dirty/);
            }).toPass({ timeout: 5000 });
        });

        test('Surplus-lending layout: viewport does not scroll and sections adapt', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');
            await featureRow.click();

            const shortId = nodes.feature.changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            const details = await getDetailsWebview(page);
            const container = details.locator('.commit-details-container');
            await expect(container).toBeVisible();

            // Verify container fits within viewport without overflow
            const scrollInfo = await details.evaluate(() => {
                return {
                    docScrollHeight: document.documentElement.scrollHeight,
                    docClientHeight: document.documentElement.clientHeight,
                    bodyScrollHeight: document.body.scrollHeight,
                    bodyClientHeight: document.body.clientHeight,
                };
            });
            expect(scrollInfo.docScrollHeight).toBeLessThanOrEqual(scrollInfo.docClientHeight);
            expect(scrollInfo.bodyScrollHeight).toBeLessThanOrEqual(scrollInfo.bodyClientHeight);

            // Verify textarea has no sash resize handle
            await expect(details.locator('.sash-corner')).toHaveCount(0);

            // Verify PersonInfo has no icons
            await expect(details.locator('.person-icon')).toHaveCount(0);
        });
    });

    test.describe('Format on Save', () => {
        test.beforeEach(async ({ vscode }) => {
            const extraSettings = {
                'jj-view.commit.formatDescriptionOnSave': true,
            };
            const setup = await vscode.openWorkspace(repo, extraSettings);
            page = setup.page;

            await focusJJLog(page);
        });

        test('Format on save works from the commit details page', async () => {
            const featureRow = await waitForLogCommitRow(page, 'add feature');
            await featureRow.click();

            const shortId = nodes.feature.changeId.substring(0, 3);
            await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
                timeout: 15000,
            });

            // Wait for details webview
            const detailsFrame = await getDetailsWebview(page);
            const textarea = detailsFrame.locator('textarea');
            await expect(textarea).toBeVisible({ timeout: 10000 });

            const longBody =
                'This is a very long body text that should be wrapped onto multiple lines when saved because it exceeds the limit of seventy-two characters.';
            const messageToFormat = `Title line\n\n${longBody}`;

            // Type the unformatted text
            await textarea.fill(messageToFormat);

            // Find the Save Changes button
            const saveChangesButton = detailsFrame.getByRole('button', { name: /Save Changes/ });
            await expect(saveChangesButton).toBeEnabled();

            // Click save
            await saveChangesButton.click();

            // Wait for description to be formatted in the repo
            await expect(async () => {
                const desc = repo.getDescription(nodes.feature.changeId);
                const expectedDesc = `Title line\n\nThis is a very long body text that should be wrapped onto multiple lines\nwhen saved because it exceeds the limit of seventy-two characters.`;
                expect(desc).toBe(expectedDesc);
                expect(desc.split('\n').length).toBeGreaterThan(2);
            }).toPass({ timeout: 15000 });

            // Verify the textarea content has been updated to the formatted description in the UI
            await expect(textarea).toHaveValue(
                `Title line\n\nThis is a very long body text that should be wrapped onto multiple lines\nwhen saved because it exceeds the limit of seventy-two characters.`,
                { timeout: 10000 },
            );
        });
    });

    test('Alt-clicking files opens diff beside Commit Details as a focused preview tab and reuses the split group (#729)', async ({
        vscode,
    }) => {
        const setup = await vscode.openWorkspace(repo, {}, {}, true);
        page = setup.page;
        await focusJJLog(page);

        const initialRow = await waitForLogCommitRow(page, 'initial setup');
        await initialRow.click();

        const shortId = nodes.initial.changeId.substring(0, 3);
        await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
            timeout: 15000,
        });

        const details = await getDetailsWebview(page);
        const fileF = details.locator('.file-row[data-file-path="f.txt"]');
        const fileG = details.locator('.file-row[data-file-path="g.txt"]');
        await expect(fileF).toBeVisible({ timeout: 10000 });
        await expect(fileG).toBeVisible({ timeout: 10000 });

        await expect(page.locator('.editor-group-container')).toHaveCount(1);

        // Alt-click f.txt -> opens beside in group 2 as a focused preview diff
        await fileF.click({ modifiers: ['Alt'] });
        await expect(page.locator('.editor-group-container')).toHaveCount(2, { timeout: 10000 });
        const secondGroup = page.locator('.editor-group-container').nth(1);
        await expect(secondGroup.getByRole('tab', { name: /f\.txt/ })).toBeVisible({ timeout: 10000 });
        await expect(secondGroup).toHaveClass(/active/);

        // Return focus to Commit Details in group 1 and Alt-click g.txt -> reuses group 2 preview tab
        const firstGroup = page.locator('.editor-group-container').nth(0);
        await firstGroup.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) }).click();
        await fileG.click({ modifiers: ['Alt'] });
        await expect(page.locator('.editor-group-container')).toHaveCount(2, { timeout: 10000 });
        await expect(secondGroup.getByRole('tab', { name: /g\.txt/ })).toBeVisible({ timeout: 10000 });
        await expect(secondGroup.getByRole('tab', { name: /f\.txt/ })).toHaveCount(0);
        await expect(secondGroup).toHaveClass(/active/);
    });

    test('File context menu exposes working copy open and path copy actions, and message editor is resizable (#424)', async ({
        vscode,
    }) => {
        const setup = await vscode.openWorkspace(repo, {}, {}, true);
        page = setup.page;
        await focusJJLog(page);

        const initialRow = await waitForLogCommitRow(page, 'initial setup');
        await initialRow.click();

        const shortId = nodes.initial.changeId.substring(0, 3);
        await expect(page.getByRole('tab', { name: new RegExp(`^Commit: ${shortId}`) })).toBeVisible({
            timeout: 15000,
        });

        const details = await getDetailsWebview(page);
        const fileF = details.locator('.file-row[data-file-path="f.txt"]');
        await expect(fileF).toBeVisible({ timeout: 10000 });

        // Context menu exposes working copy and copy path actions
        await fileF.click({ button: 'right' });
        const menu = details.locator('[data-testid="commit-details-file-context-menu"]');
        await expect(menu).toBeVisible({ timeout: 5000 });
        await expect(details.locator('[data-testid="details-open-file-working-copy"]')).toBeVisible();
        await expect(details.locator('[data-testid="details-copy-file-path"]')).toBeVisible();
        await expect(details.locator('[data-testid="details-copy-relative-file-path"]')).toBeVisible();

        // Copy Relative Path and Open File in Working Copy dismiss menu cleanly
        await details.locator('[data-testid="details-copy-relative-file-path"]').click();
        await expect(menu).toBeHidden({ timeout: 5000 });

        // Resizer changes editor height via pointer drag and keyboard, and resets on double-click
        const resizer = details.locator('[data-testid="commit-message-resizer"]');
        const editorSection = details.locator('.editor-section');
        await expect(resizer).toBeVisible({ timeout: 5000 });

        const initialHeight = await editorSection.evaluate((el) => el.getBoundingClientRect().height);
        const resizerBox = await resizer.boundingBox();
        if (!resizerBox) {
            throw new Error('Resizer bounding box not found');
        }
        const startX = resizerBox.x + resizerBox.width / 2;
        const startY = resizerBox.y + resizerBox.height / 2;
        await page.mouse.move(startX, startY);
        try {
            await page.mouse.down();
            await page.mouse.move(startX, startY + 60, { steps: 5 });
        } finally {
            await page.mouse.up();
        }
        await expect
            .poll(async () => editorSection.evaluate((el) => el.getBoundingClientRect().height), { timeout: 5000 })
            .toBeGreaterThan(initialHeight + 20);

        const afterDragHeight = await editorSection.evaluate((el) => el.getBoundingClientRect().height);
        await resizer.focus();
        await page.keyboard.press('ArrowUp');
        await expect
            .poll(async () => editorSection.evaluate((el) => el.getBoundingClientRect().height), { timeout: 5000 })
            .toBeLessThan(afterDragHeight);

        await resizer.dblclick();
        await expect
            .poll(
                async () =>
                    Math.abs((await editorSection.evaluate((el) => el.getBoundingClientRect().height)) - initialHeight),
                {
                    timeout: 5000,
                },
            )
            .toBeLessThan(4);
    });
});
