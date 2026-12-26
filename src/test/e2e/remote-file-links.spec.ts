/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { TestRepo } from '../test-repo';
import { rightClickAndSelect, test } from './e2e-helpers';

function setRemoteUrl(repoPath: string, name: string, url: string): void {
    cp.execFileSync(TestRepo.getJjBinary(), ['git', 'remote', 'set-url', name, url], {
        cwd: repoPath,
        stdio: 'ignore',
    });
}

test.describe('Remote File Links in VS Code Editor Menus (#713)', () => {
    let repo: TestRepo | undefined;
    let bareRemoteDir: string | undefined;
    let page: Page;
    let pushedCommitSha: string;

    test.beforeEach(async ({ vscode }) => {
        repo = new TestRepo();
        repo.init();
        bareRemoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-view-vscode-remote-'));
        cp.execFileSync(TestRepo.getGitBinary(), ['init', '--bare', bareRemoteDir], {
            stdio: 'ignore',
        });

        repo.addRemote('origin', bareRemoteDir);
        repo.writeFile(
            'src/demo.ts',
            [
                'export function alpha(): number {',
                '    const first = 1;',
                '    const second = 2;',
                '    const third = 3;',
                '    return first + second + third;',
                '}',
                '',
            ].join('\n'),
        );
        repo.describe('feat: initial pushed commit');
        repo.bookmark('main', '@');
        pushedCommitSha = repo.getCommitId('@');
        repo.gitPush('main');

        setRemoteUrl(repo.path, 'origin', 'https://github.com/acme/jj-view-e2e.git');

        const setup = await vscode.openWorkspace(repo);
        page = setup.page;
    });

    test.afterEach(async () => {
        try {
            if (bareRemoteDir) {
                fs.rmSync(bareRemoteDir, { recursive: true, force: true });
                bareRemoteDir = undefined;
            }
        } finally {
            if (repo) {
                await repo.dispose();
                repo = undefined;
            }
        }
    });

    test('shows remote file actions in both line number context menu and editor context menu', async ({ vscode }) => {
        if (!repo) {
            throw new Error('Test repository not initialized');
        }

        const filePath = path.resolve(repo.path, 'src', 'demo.ts');
        await vscode.openFileInEditor(filePath);
        const tab = page.getByRole('tab', { name: 'demo.ts', selected: true });
        await expect(tab).toBeVisible({ timeout: 10000 });
        const editor = page.locator('.editor-instance .monaco-editor').first();
        await expect(editor).toBeVisible({ timeout: 10000 });

        const expectedBaseUrl = `https://github.com/acme/jj-view-e2e/blob/${pushedCommitSha}/src/demo.ts`;

        // 1. Place cursor on line 1, then right-click line number 4 in the gutter -> copies #L4
        await vscode.evaluate(async (vsc) => {
            const active = vsc.window.activeTextEditor;
            if (!active) {
                throw new Error('Expected active text editor');
            }
            active.selection = new vsc.Selection(0, 0, 0, 0);
            await vsc.env.clipboard.writeText('');
        });

        const line4Gutter = editor.locator('.margin .line-numbers', { hasText: /^4$/ }).first();
        await expect(line4Gutter).toBeVisible({ timeout: 5000 });

        await expect(async () => {
            await page.keyboard.press('Escape');
            await line4Gutter.click({ button: 'right' });
            const menu = page.locator(
                '.monaco-menu-container:not([aria-hidden="true"]):not(.chat-response-selection-menu)',
            );
            await expect(menu.locator('.action-item', { hasText: 'Open File on Remote' }).first()).toBeVisible({
                timeout: 1000,
            });
            const copyItem = menu.locator('.action-item', { hasText: 'Copy Remote File Link' }).first();
            await expect(copyItem).toBeVisible({ timeout: 1000 });
            const rect = await copyItem.boundingBox();
            if (!rect || rect.width === 0 || rect.height === 0) {
                throw new Error('Ghost menu detected for Copy Remote File Link');
            }
            await copyItem.click();
            await expect(menu).toBeHidden({ timeout: 5000 });
        }).toPass({ timeout: 15000, intervals: [250, 500] });

        await expect
            .poll(async () => vscode.evaluate(async (vsc) => vsc.env.clipboard.readText()))
            .toBe(`${expectedBaseUrl}#L4`);

        // 2. Select lines 2..4 (ending at column 0 of line 5, like gutter drag), right-click line number 3 -> copies #L2-L4
        await vscode.evaluate(async (vsc) => {
            const active = vsc.window.activeTextEditor;
            if (!active) {
                throw new Error('Expected active text editor');
            }
            active.selection = new vsc.Selection(1, 0, 4, 0);
            await vsc.env.clipboard.writeText('');
        });

        const line3Gutter = editor.locator('.margin .line-numbers', { hasText: /^3$/ }).first();
        await expect(line3Gutter).toBeVisible({ timeout: 5000 });
        await rightClickAndSelect(page, line3Gutter, 'Copy Remote File Link');

        await expect
            .poll(async () => vscode.evaluate(async (vsc) => vsc.env.clipboard.readText()))
            .toBe(`${expectedBaseUrl}#L2-L4`);

        // 3. Right-click inside the editor text body -> both actions remain in editor/context and copy #L2-L4
        await vscode.evaluate(async (vsc) => {
            await vsc.env.clipboard.writeText('');
        });

        const line3ViewLine = editor.locator('.view-lines .view-line', { hasText: 'const second = 2;' }).first();
        await expect(line3ViewLine).toBeVisible({ timeout: 5000 });

        const menu = page.locator(
            '.monaco-menu-container:not([aria-hidden="true"]):not(.chat-response-selection-menu)',
        );
        await expect(async () => {
            await page.keyboard.press('Escape');
            await line3ViewLine.click({ button: 'right', position: { x: 20, y: 8 } });
            await expect(menu.locator('.action-item', { hasText: 'Open File on Remote' }).first()).toBeVisible({
                timeout: 1000,
            });
            await expect(menu.locator('.action-item', { hasText: 'Copy Remote File Link' }).first()).toBeVisible({
                timeout: 1000,
            });
        }).toPass({ timeout: 15000, intervals: [250, 500] });

        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden({ timeout: 5000 });
        await rightClickAndSelect(page, line3ViewLine, 'Copy Remote File Link');

        await expect
            .poll(async () => vscode.evaluate(async (vsc) => vsc.env.clipboard.readText()))
            .toBe(`${expectedBaseUrl}#L2-L4`);
    });
});
