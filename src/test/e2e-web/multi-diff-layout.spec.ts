/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACT_DIR, expect, test, waitForScmReady } from './standalone-fixture';

function makeLines(prefix: string, count: number): string {
    return Array.from({ length: count }, (_, i) => `export const ${prefix}_line_${i + 1} = "value_${i + 1}";`).join(
        '\n',
    );
}

// 1x1 PNG buffers for testing mixed text + image multi-diff rendering
const TINY_PNG_A = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
);
const TINY_PNG_B = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
);

interface ContainerDiag {
    name: string;
    hostHeight: number;
    headerHeight: number;
    diffHeight: number;
    clippedDiffPx: number;
    metadataRight: number;
    separatorHeights: number[];
    codeColWidths: number[];
    isLightRendered: boolean;
}

interface LayoutDiagnostics {
    containerClientHeight: number;
    containerScrollHeight: number;
    containerScrollTop: number;
    toggleRect: { left: number; right: number; top: number; bottom: number } | null;
    containers: ContainerDiag[];
}

async function collectDiagnostics(page: Page): Promise<LayoutDiagnostics> {
    return await page.evaluate(() => {
        const viewer = document.querySelector<HTMLElement>('[data-testid="pierre-multi-diff-viewer"]');
        const contentContainer = viewer?.querySelector<HTMLElement>('[data-testid="multi-diff-content-container"]');
        const toggle = viewer?.querySelector<HTMLElement>('.diff-style-toggle-floating');
        const toggleBox = toggle?.getBoundingClientRect();

        const containers = Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid="pierre-multi-diff-viewer"] diffs-container'),
        ).map((c) => {
            const r = c.getBoundingClientRect();
            const sr = c.shadowRoot;
            const header = sr?.querySelector<HTMLElement>('[data-diffs-header]');
            const metadata = header?.querySelector<HTMLElement>('[data-metadata]');
            const diffEl = sr?.querySelector<HTMLElement>('[data-diff], [data-file]');
            const separators = Array.from(
                sr?.querySelectorAll<HTMLElement>('[data-content] [data-separator="line-info"][data-expand-index]') ??
                    [],
            );
            const codeCols = Array.from(sr?.querySelectorAll<HTMLElement>('[data-code]') ?? []);
            const headerRect = header?.getBoundingClientRect();
            const diffRect = diffEl?.getBoundingClientRect();
            const metaRect = metadata?.getBoundingClientRect();
            const themeStyle = sr?.querySelector<HTMLStyleElement>('style[data-theme-css]')?.textContent ?? '';
            const isLightRendered =
                diffEl?.getAttribute('data-theme-type') === 'light' ||
                themeStyle.includes('color-scheme: light') ||
                getComputedStyle(c).colorScheme === 'light';
            return {
                name:
                    header?.querySelector('[data-title]')?.textContent?.trim() ??
                    header?.textContent?.trim() ??
                    '(no header)',
                hostHeight: Math.round(r.height),
                headerHeight: headerRect ? Math.round(headerRect.height) : 0,
                diffHeight: diffRect ? Math.round(diffRect.height) : 0,
                clippedDiffPx: Math.max(0, c.scrollHeight - c.clientHeight),
                metadataRight: metaRect ? Math.round(metaRect.right) : 0,
                separatorHeights: separators.map((s) => Math.round(s.getBoundingClientRect().height)),
                codeColWidths: codeCols.map((col) => Math.round(col.getBoundingClientRect().width)),
                isLightRendered,
            };
        });

        return {
            containerClientHeight: contentContainer?.clientHeight ?? 0,
            containerScrollHeight: contentContainer?.scrollHeight ?? 0,
            containerScrollTop: Math.round(contentContainer?.scrollTop ?? 0),
            toggleRect: toggleBox
                ? {
                      left: Math.round(toggleBox.left),
                      right: Math.round(toggleBox.right),
                      top: Math.round(toggleBox.top),
                      bottom: Math.round(toggleBox.bottom),
                  }
                : null,
            containers,
        };
    });
}

test.describe('Multi-Diff Web Layout & Virtualization', () => {
    test('gives every file full diff height, scrolls smoothly via CodeView, avoids header overlap, and expands hunks cleanly', async ({
        page,
        server,
        testRepo,
    }) => {
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => {
            const isExpectedSidecarError =
                err.message.includes('agentapi failed') || err.message.includes('agentapi binary not found');
            if (!isExpectedSidecarError) {
                pageErrors.push(err.message);
            }
        });

        // Create 6 varied files to exercise small, medium, large, added, deleted, and renamed diffs
        testRepo.writeFile('a-small.ts', 'const a = 1;\nconst b = 2;\n');
        testRepo.writeFile(
            'b-medium.ts',
            `${makeLines('med_top', 5)}\n${makeLines('med_ctx', 35)}\n${makeLines('med_bot', 5)}\n`,
        );
        testRepo.writeFile('c-large.ts', `${makeLines('large', 120)}\n`);
        testRepo.writeFile('d-deleted.ts', `${makeLines('del', 25)}\n`);
        testRepo.writeFile('e-old-name.ts', `${makeLines('ren', 15)}\n`);
        testRepo.describe('baseline commit');
        testRepo.new();

        testRepo.writeFile('a-small.ts', 'const a = 100;\nconst b = 2;\nconst c = 3;\n');
        testRepo.writeFile(
            'b-medium.ts',
            `${makeLines('med_top_changed', 5)}\n${makeLines('med_ctx', 35)}\n${makeLines('med_bot_changed', 5)}\n`,
        );
        const largeModLines = Array.from({ length: 120 }, (_, i) =>
            i % 20 === 5
                ? `export const large_line_${i + 1} = "UPDATED_VALUE_${i + 1}_with_a_fairly_long_line_to_test_horizontal_overflow_and_split_columns";`
                : `export const large_line_${i + 1} = "value_${i + 1}";`,
        );
        testRepo.writeFile('c-large.ts', `${largeModLines.join('\n')}\n`);
        testRepo.deleteFile('d-deleted.ts');
        testRepo.deleteFile('e-old-name.ts');
        testRepo.writeFile('e-new-name.ts', `${makeLines('ren', 15)}\nexport const extra = true;\n`);
        testRepo.writeFile('f-added.ts', `${makeLines('added', 30)}\n`);

        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(server.serverUrl);
        await waitForScmReady(page);

        const workingCopyHeader = page.locator('[data-testid="scm-group-header-working-copy"]');
        await workingCopyHeader.hover();
        const multiDiffBtn = workingCopyHeader.locator('[data-testid="scm-group-action-jj-view.showMultiFileDiff"]');
        await expect(multiDiffBtn).toBeVisible({ timeout: 5000 });
        await multiDiffBtn.click();

        const multiDiffViewer = page.locator('[data-testid="pierre-multi-diff-viewer"]');
        await expect(multiDiffViewer).toBeVisible({ timeout: 15000 });

        // Wait until CodeView has rendered initial visible files and seams
        await expect
            .poll(
                async () => {
                    const d = await collectDiagnostics(page);
                    const bMed = d.containers.find((c) => c.name === 'b-medium.ts');
                    return Boolean(bMed && bMed.separatorHeights.length > 0 && d.containerClientHeight > 0);
                },
                { timeout: 15000 },
            )
            .toBe(true);

        const diagTop = await collectDiagnostics(page);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'multi-diff-layout-top.png') });

        // 1. Bounded scroll root virtualizes offscreen bottom files while preserving full scrollable height
        expect(diagTop.containerScrollHeight).toBeGreaterThan(diagTop.containerClientHeight * 2);
        expect(diagTop.containers.some((c) => c.name === 'f-added.ts')).toBe(false);

        // 2. b-medium.ts (which has a collapsed hunk separator) MUST NOT be crushed to 76px / 32px
        const bMedTop = diagTop.containers.find((c) => c.name === 'b-medium.ts');
        expect(bMedTop).toBeDefined();
        expect(bMedTop?.diffHeight).toBeGreaterThan(250);
        expect(bMedTop?.clippedDiffPx).toBeLessThanOrEqual(2);
        expect(bMedTop?.separatorHeights.length).toBeGreaterThan(0);
        for (const sepHeight of bMedTop?.separatorHeights ?? []) {
            expect(sepHeight).toBe(32);
        }

        // 3. No rendered file container should clip its diff body
        for (const c of diagTop.containers) {
            expect(c.clippedDiffPx, `${c.name} should not clip`).toBeLessThanOrEqual(2);
            expect(c.headerHeight, `${c.name} header should stay 44px`).toBe(44);
            if (c.codeColWidths.length === 2) {
                expect(Math.abs(c.codeColWidths[0] - c.codeColWidths[1])).toBeLessThanOrEqual(4);
            }
        }

        // 4. Floating Split/Unified toggle must NOT overlap a-small.ts metadata stats
        const aSmallTop = diagTop.containers.find((c) => c.name === 'a-small.ts');
        expect(aSmallTop).toBeDefined();
        expect(diagTop.toggleRect).not.toBeNull();
        expect(aSmallTop?.metadataRight).toBeGreaterThan(0);
        expect(aSmallTop?.metadataRight ?? 0).toBeLessThan(diagTop.toggleRect?.left ?? 0);

        // 5. Scroll smoothly through middle (c-large.ts) — top files virtualize out and c-large.ts renders fully
        const scroller = page.locator('[data-testid="multi-diff-content-container"]');
        await scroller.evaluate((el) => {
            el.scrollTop = 900;
        });
        await expect
            .poll(
                async () => {
                    const d = await collectDiagnostics(page);
                    const cLarge = d.containers.find((c) => c.name === 'c-large.ts');
                    return (
                        d.containerScrollTop >= 850 &&
                        !d.containers.some((c) => c.name === 'a-small.ts') &&
                        (cLarge?.diffHeight ?? 0) > 600
                    );
                },
                { timeout: 5000 },
            )
            .toBe(true);

        const diagMid = await collectDiagnostics(page);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'multi-diff-layout-mid.png') });

        const cLargeMid = diagMid.containers.find((c) => c.name === 'c-large.ts');
        expect(cLargeMid).toBeDefined();
        expect(cLargeMid?.diffHeight).toBeGreaterThan(600);
        expect(cLargeMid?.clippedDiffPx).toBeLessThanOrEqual(2);
        expect(cLargeMid?.codeColWidths).toHaveLength(2);
        expect(Math.abs((cLargeMid?.codeColWidths[0] ?? 0) - (cLargeMid?.codeColWidths[1] ?? 0))).toBeLessThanOrEqual(
            4,
        );

        // 6. Scroll to bottom (e-new-name.ts and f-added.ts)
        await scroller.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
        });
        await expect
            .poll(
                async () => {
                    const d = await collectDiagnostics(page);
                    return (
                        d.containers.some((c) => c.name === 'e-new-name.ts') &&
                        d.containers.some((c) => c.name === 'f-added.ts')
                    );
                },
                { timeout: 5000 },
            )
            .toBe(true);

        const diagBot = await collectDiagnostics(page);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'multi-diff-layout-bottom.png') });

        const eRenamedBot = diagBot.containers.find((c) => c.name === 'e-new-name.ts');
        expect(eRenamedBot).toBeDefined();
        expect(eRenamedBot?.diffHeight).toBeGreaterThan(100);
        expect(eRenamedBot?.clippedDiffPx).toBeLessThanOrEqual(2);

        const fAddedBot = diagBot.containers.find((c) => c.name === 'f-added.ts');
        expect(fAddedBot).toBeDefined();
        expect(fAddedBot?.diffHeight).toBeGreaterThan(500);
        expect(fAddedBot?.clippedDiffPx).toBeLessThanOrEqual(2);

        // 7. Scroll back to top, expand hunk in b-medium.ts, verify height grows cleanly without clipping
        await scroller.evaluate((el) => {
            el.scrollTop = 0;
        });
        await expect
            .poll(
                async () => {
                    const d = await collectDiagnostics(page);
                    return d.containers.some((c) => c.name === 'b-medium.ts');
                },
                { timeout: 5000 },
            )
            .toBe(true);
        const beforeExpandHeight = (await collectDiagnostics(page)).containers.find(
            (c) => c.name === 'b-medium.ts',
        )?.hostHeight;
        const bMediumExpandAll = multiDiffViewer
            .locator('.jj-hunk-seam.additions-half [data-role="expand-all"]')
            .first();
        await expect(bMediumExpandAll).toBeVisible({ timeout: 5000 });
        await bMediumExpandAll.click();
        await expect
            .poll(
                async () => {
                    const d = await collectDiagnostics(page);
                    return d.containers.find((c) => c.name === 'b-medium.ts')?.hostHeight ?? 0;
                },
                { timeout: 5000 },
            )
            .toBeGreaterThan((beforeExpandHeight ?? 0) + 100);

        const afterExpandDiag = await collectDiagnostics(page);
        const bMedExpanded = afterExpandDiag.containers.find((c) => c.name === 'b-medium.ts');
        expect(bMedExpanded?.clippedDiffPx).toBeLessThanOrEqual(2);

        // 8. Toggle Unified mode and verify zero clipping
        const unifiedBtn = multiDiffViewer.locator('[data-testid="toggle-unified-diff"]');
        await unifiedBtn.click();
        await expect(unifiedBtn).toHaveClass(/active/);
        await expect
            .poll(
                async () => {
                    const d = await collectDiagnostics(page);
                    return d.containers.length > 0 && d.containers.every((c) => c.codeColWidths.length === 1);
                },
                { timeout: 5000 },
            )
            .toBe(true);
        const diagUnified = await collectDiagnostics(page);
        for (const c of diagUnified.containers) {
            expect(c.clippedDiffPx, `${c.name} in unified should not clip`).toBeLessThanOrEqual(2);
        }
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'multi-diff-layout-unified.png') });

        // 9. Switch back to Split & verify real light theme via Command Palette
        await multiDiffViewer.locator('[data-testid="toggle-split-diff"]').click();
        await page.keyboard.press('Control+Shift+P');
        const quickInput = page.locator('[data-testid="quick-input-widget"]');
        await expect(quickInput).toBeVisible();
        const paletteInput = page.locator('[data-testid="quick-input-text-input"]');
        await paletteInput.fill('Color Theme');
        await page.locator('[data-testid="quick-pick-item-workbench.action.selectTheme"]').click();
        await expect(page.locator('[data-testid="quick-input-title"]')).toHaveText('Select Color Theme');
        await paletteInput.fill('github-light');
        await page.locator('[data-testid="quick-pick-item-github-light"]').click();

        await expect
            .poll(async () => {
                return await page.evaluate(() => ({
                    bodyClass: document.body.className,
                    theme: document.documentElement.getAttribute('data-theme'),
                }));
            })
            .toEqual({
                bodyClass: expect.stringContaining('vscode-light'),
                theme: 'github-light',
            });
        // Wait for CodeView to finish re-rendering in light mode with fresh seams
        await expect
            .poll(
                async () => {
                    const d = await collectDiagnostics(page);
                    const bMed = d.containers.find((c) => c.name === 'b-medium.ts');
                    return Boolean(
                        bMed?.isLightRendered &&
                            bMed.separatorHeights.length > 0 &&
                            bMed.diffHeight > 250 &&
                            bMed.clippedDiffPx <= 2,
                    );
                },
                { timeout: 10000 },
            )
            .toBe(true);
        const diagLight = await collectDiagnostics(page);
        for (const c of diagLight.containers) {
            expect(c.clippedDiffPx, `${c.name} in light theme should not clip`).toBeLessThanOrEqual(2);
        }
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'multi-diff-layout-light.png') });

        expect(pageErrors).toEqual([]);
    });

    test('renders mixed text and image diffs in a single CodeView scroll container and auto-switches narrow panes to unified', async ({
        page,
        server,
        testRepo,
    }) => {
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => {
            const isExpectedSidecarError =
                err.message.includes('agentapi failed') || err.message.includes('agentapi binary not found');
            if (!isExpectedSidecarError) {
                pageErrors.push(err.message);
            }
        });

        testRepo.writeFile('readme.txt', `${makeLines('doc', 40)}\n`);
        testRepo.writeBinaryFile('assets/logo.png', TINY_PNG_A);
        testRepo.describe('baseline with image');
        testRepo.new();

        testRepo.writeFile(
            'readme.txt',
            `export const doc_line_1 = "updated";\n${makeLines('doc', 40).split('\n').slice(1).join('\n')}\nexport const tail = true;\n`,
        );
        testRepo.writeBinaryFile('assets/logo.png', TINY_PNG_B);

        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(server.serverUrl);
        await waitForScmReady(page);

        const workingCopyHeader = page.locator('[data-testid="scm-group-header-working-copy"]');
        await workingCopyHeader.hover();
        await workingCopyHeader.locator('[data-testid="scm-group-action-jj-view.showMultiFileDiff"]').click();

        const multiDiffViewer = page.locator('[data-testid="pierre-multi-diff-viewer"]');
        await expect(multiDiffViewer).toBeVisible({ timeout: 15000 });

        // Both text diff and image diff card should live inside the single multi-diff scroll container
        const scroller = multiDiffViewer.locator('[data-testid="multi-diff-content-container"]');
        await expect(scroller.locator('diffs-container').first()).toBeVisible({ timeout: 10000 });
        await expect(scroller.locator('[data-testid="multi-diff-image-card"]')).toHaveCount(1, { timeout: 10000 });
        await expect(scroller.locator('[data-testid="image-diff-viewer"]')).toBeVisible();

        // Scroll to bottom to verify image card is reachable within the single scroll container
        await scroller.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
        });
        await expect(scroller.locator('[data-testid="image-diff-file-header"]')).toBeInViewport();

        // Narrow viewport (< 600px editor width) should automatically switch from split to unified
        await page.setViewportSize({ width: 760, height: 800 });
        await expect(multiDiffViewer.locator('[data-testid="toggle-unified-diff"]')).toHaveClass(/active/, {
            timeout: 5000,
        });

        expect(pageErrors).toEqual([]);
    });
});
