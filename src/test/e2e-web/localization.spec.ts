/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ARTIFACT_DIR, expect, recordGifFlow, test, waitForScmReady } from './standalone-fixture';

function withQueryParam(baseUrl: string, key: string, value: string): string {
    const parsed = new URL(baseUrl);
    parsed.searchParams.set(key, value);
    return parsed.toString();
}

function collectUnexpectedPageError(err: Error, target: Error[]): void {
    const isAgentApiProbe =
        err.message.includes('agentapi failed') || err.message.includes('agentapi binary not found');
    if (!isAgentApiProbe) {
        target.push(err);
    }
}

test.describe('Standalone Web Localization (i18n)', () => {
    test('loads Chinese UI via ?lang=zh-cn with zero page errors and renders Localized surfaces', async ({
        page,
        server,
        testRepo,
    }) => {
        testRepo.writeFile('hello.txt', 'hello world\n');
        const pageErrors: Error[] = [];
        page.on('pageerror', (err) => collectUnexpectedPageError(err, pageErrors));

        await page.goto(withQueryParam(server.serverUrl, 'lang', 'zh-cn'));
        await waitForScmReady(page);

        await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('zh-cn');
        await expect(page.locator('[data-testid="scm-header"] .scm-title')).toContainText('源代码管理');
        await expect(page.locator('[data-testid="scm-header"] .scm-title')).not.toContainText('SOURCE CONTROL');
        await expect(page.locator('[data-testid="log-header"] .log-title')).toContainText('JJ 日志');
        await expect(page.locator('[data-testid="status-connection"]')).toContainText('主机已连接');
        await expect(page.locator('[data-testid="status-connection"]')).not.toContainText('Host Connected');
        await expect(page.locator('[data-testid="scm-pane"]')).not.toContainText('Working Copy');

        // Command Palette localized built-in + manifest command titles
        await page.keyboard.press('Control+Shift+P');
        const widget = page.locator('[data-testid="quick-input-widget"]');
        await expect(widget).toBeVisible();
        await expect(page.locator('[data-testid="quick-input-title"]')).toHaveText('命令面板');
        await expect(page.locator('[data-testid="quick-pick-item-jj-view.commit"]')).toContainText('提交');
        await expect(page.locator('[data-testid="quick-pick-item-jj-view.selectLanguage"]')).toContainText(
            '配置显示语言',
        );

        // Open Language Picker and verify no English 'Auto (Browser Language)' leak
        await page.locator('[data-testid="quick-pick-item-jj-view.selectLanguage"]').click();
        const autoItem = page.locator('[data-testid="quick-pick-item-auto"]');
        await expect(autoItem).toBeVisible();
        await expect(autoItem).toContainText('自动（浏览器语言）');
        await expect(autoItem).toContainText('当前: zh-cn');
        await expect(autoItem).not.toContainText('Auto (Browser Language)');

        await page.keyboard.press('Escape');
        await expect(widget).toHaveCount(0);

        // Settings Modal localized chrome
        await page.locator('[data-testid="scm-settings-button"]').click();
        const modal = page.locator('[data-testid="settings-modal"]');
        await expect(modal).toBeVisible();
        await expect(modal.locator('#settings-title')).toHaveText('设置');
        await expect(modal.locator('[data-testid="category-btn-appearance"]')).toContainText('外观');
        await expect(modal.locator('[data-testid="setting-item-appearance.language"]')).toContainText('显示语言');

        expect(pageErrors).toEqual([]);
    });

    test('supports live switching between English and Chinese, persists across reload, and captures dark/light visual artifacts', async ({
        page,
        server,
        testRepo,
    }) => {
        testRepo.writeFile('src.ts', 'export const greeting = "hello";\n');

        const pageErrors: Error[] = [];
        page.on('pageerror', (err) => collectUnexpectedPageError(err, pageErrors));

        await page.goto(server.serverUrl);
        await waitForScmReady(page);

        // Verify initial English state
        await expect(page.locator('[data-testid="scm-header"] .scm-title')).toContainText('SOURCE CONTROL');
        await expect(page.locator('[data-testid="status-connection"]')).toContainText('Host Connected');

        const gifPath = path.join(ARTIFACT_DIR, 'l10n-live-switch.gif');
        const darkPngPath = path.join(ARTIFACT_DIR, 'l10n-zh-cn-dark.png');
        const lightPngPath = path.join(ARTIFACT_DIR, 'l10n-zh-cn-light.png');

        await recordGifFlow(
            page,
            async (captureFrame) => {
                // Frame 1: Initial English dark UI
                await captureFrame();

                // Open Settings and select zh-cn
                await page.locator('[data-testid="scm-settings-button"]').click();
                const modal = page.locator('[data-testid="settings-modal"]');
                await expect(modal).toBeVisible();
                await captureFrame();

                const langSelect = page.locator('[data-testid="setting-control-appearance.language"]');
                await expect(langSelect).toBeVisible();
                await langSelect.selectOption('zh-cn');

                // Live UI switch without page reload
                await expect(modal.locator('#settings-title')).toHaveText('设置');
                await expect(page.locator('[data-testid="scm-header"] .scm-title')).toContainText('源代码管理');
                await expect(page.locator('[data-testid="log-header"] .log-title')).toContainText('JJ 日志');
                await expect(page.locator('[data-testid="status-connection"]')).toContainText('主机已连接');
                await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('zh-cn');
                await captureFrame();

                // Close Settings and capture Dark Chinese workspace view
                await page.keyboard.press('Escape');
                await expect(modal).toHaveCount(0);
                await page.locator('[data-testid="scm-resource-item"]').first().click();
                const diffViewer = page.locator('[data-testid="pierre-diff-viewer"]');
                await expect(diffViewer).toBeVisible();
                await expect
                    .poll(async () =>
                        diffViewer.evaluate((el) => {
                            const host = el.querySelector('diffs-container');
                            return host?.shadowRoot?.textContent?.includes('greeting') ?? false;
                        }),
                    )
                    .toBe(true);
                await page.screenshot({ path: darkPngPath });
                await captureFrame();

                // Open Command Palette in Chinese
                await page.keyboard.press('Control+Shift+P');
                await expect(page.locator('[data-testid="quick-input-title"]')).toHaveText('命令面板');
                await captureFrame();
                await page.keyboard.press('Escape');

                // Switch to Pierre Light Soft and capture Light Chinese UI screenshot
                await page.locator('[data-testid="scm-settings-button"]').click();
                await expect(modal).toBeVisible();
                await page
                    .locator('[data-testid="setting-control-appearance.theme"]')
                    .selectOption('pierre-light-soft');
                await expect
                    .poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme')))
                    .toBe('pierre-light-soft');
                await page.keyboard.press('Escape');
                await expect(modal).toHaveCount(0);
                await page.screenshot({ path: lightPngPath });
                await captureFrame();
            },
            { outputPath: gifPath, framerate: 1.5 },
        );

        expect(fs.existsSync(darkPngPath)).toBe(true);
        expect(fs.existsSync(lightPngPath)).toBe(true);
        expect(fs.existsSync(gifPath)).toBe(true);

        // Reload without ?lang= and verify persisted config still boots in Chinese
        await page.goto(server.serverUrl);
        await waitForScmReady(page);
        await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('zh-cn');
        await expect(page.locator('[data-testid="scm-header"] .scm-title')).toContainText('源代码管理');

        // Live switch back to English via Settings without reload
        await page.locator('[data-testid="scm-settings-button"]').click();
        const modal = page.locator('[data-testid="settings-modal"]');
        await expect(modal).toBeVisible();
        await page.locator('[data-testid="setting-control-appearance.language"]').selectOption('en');
        await expect(modal.locator('#settings-title')).toHaveText('Settings');
        await expect(page.locator('[data-testid="scm-header"] .scm-title')).toContainText('SOURCE CONTROL');
        await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('en');

        expect(pageErrors).toEqual([]);
    });

    test('renders German (?lang=de) and Japanese (?lang=ja) cleanly without layout clipping or page errors', async ({
        page,
        server,
        testRepo,
    }) => {
        testRepo.writeFile('sample.ts', 'export const answer = 42;\n');
        const pageErrors: Error[] = [];
        page.on('pageerror', (err) => collectUnexpectedPageError(err, pageErrors));

        // Verify German (typically verbose European UI labels) and capture dark screenshot
        await page.goto(withQueryParam(server.serverUrl, 'lang', 'de'));
        await waitForScmReady(page);
        await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('de');
        await expect(page.locator('[data-testid="scm-header"] .scm-title')).toContainText('QUELLCODEVERWALTUNG');
        await expect(page.locator('[data-testid="status-connection"]')).toContainText('Host verbunden');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

        await page.locator('[data-testid="scm-resource-item"]').first().click();
        const diffViewer = page.locator('[data-testid="pierre-diff-viewer"]');
        await expect(diffViewer).toBeVisible();
        await expect
            .poll(async () =>
                diffViewer.evaluate((el) => {
                    const host = el.querySelector('diffs-container');
                    return host?.shadowRoot?.textContent?.includes('answer') ?? false;
                }),
            )
            .toBe(true);

        const deDarkPath = path.join(ARTIFACT_DIR, 'l10n-de-dark.png');
        await page.screenshot({ path: deDarkPath });
        expect(fs.existsSync(deDarkPath)).toBe(true);

        // Verify Japanese
        await page.goto(withQueryParam(server.serverUrl, 'lang', 'ja'));
        await waitForScmReady(page);
        await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('ja');
        await expect(page.locator('[data-testid="scm-header"] .scm-title')).toContainText('ソース管理');
        await expect(page.locator('[data-testid="status-connection"]')).toContainText('ホスト接続済み');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

        expect(pageErrors).toEqual([]);
    });
});
