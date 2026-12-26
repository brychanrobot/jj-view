// @vitest-environment happy-dom
/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import esbuild from 'esbuild';
import sveltePlugin from 'esbuild-svelte';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { JjStatusEntry } from '../core/jj-types';
import type { WebviewTransport } from '../core/webview/transport/types';

interface BaseProps {
    changeId: string;
    commitId: string;
    description: string;
    files: JjStatusEntry[];
    isImmutable: boolean;
    onSave: () => void;
    onOpenDiff: (file: JjStatusEntry, isImmutable: boolean) => void;
    onOpenMultiDiff: () => void;
    onDescriptionChange?: (description: string, selectionStart: number, selectionEnd: number) => void;
    onSplitFiles?: (paths: string[], placement: 'before' | 'after') => void;
    onOpenFileOnRemote?: (file: JjStatusEntry) => void;
    onCopyRemoteFileUrl?: (file: JjStatusEntry) => void;
}

const baseProps: BaseProps = {
    changeId: 'krsyowswxmxnqznrtlpuyutskyzrpunp',
    commitId: 'abcdef1234567890abcdef1234567890abcdef12',
    description: 'Initial description',
    files: [],
    isImmutable: false,
    onSave: () => {},
    onOpenDiff: () => {},
    onOpenMultiDiff: () => {},
};

let ssrHtml = '';
let clientMod: {
    hydrateDetails: (target: Element, props: BaseProps) => () => void;
    mountDetails: (target: Element, props: BaseProps) => () => void;
    mountApp: (target: Element, transport: WebviewTransport) => () => void;
    flush: () => void;
};

beforeAll(async () => {
    // Vitest resolves Svelte with Node/server conditions by default, where `hydrate()` is
    // unavailable. Compile tiny SSR and client helpers with the exact esbuild-svelte configs
    // used in production (`esbuild.js`) and run the client helper against happy-dom.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-view-commit-details-hydration-'));
    const ssrOut = path.join(tmpDir, 'ssr.cjs');
    const clientOut = path.join(tmpDir, 'client.cjs');
    const repoRoot = path.resolve(__dirname, '../..');
    const componentPath = path.resolve(__dirname, '../core/webview/commit-details/CommitDetails.svelte');
    const appPath = path.resolve(__dirname, '../core/webview/commit-details/CommitDetailsApp.svelte');
    const bridgePath = path.resolve(__dirname, '../core/webview/transport/bridge.svelte.ts');
    const transportTypesPath = path.resolve(__dirname, '../core/webview/transport/types.ts');

    try {
        await Promise.all([
            esbuild.build({
                absWorkingDir: repoRoot,
                stdin: {
                    contents: `import { render } from 'svelte/server';
import CommitDetails from ${JSON.stringify(componentPath)};
export function renderSsr(props: Record<string, unknown>): string {
    return render(CommitDetails, { props }).body;
}
`,
                    resolveDir: repoRoot,
                    loader: 'ts',
                },
                bundle: true,
                format: 'cjs',
                platform: 'node',
                outfile: ssrOut,
                logLevel: 'silent',
                plugins: [
                    sveltePlugin({
                        compilerOptions: {
                            dev: false,
                            generate: 'server',
                        },
                    }),
                ],
            }),
            esbuild.build({
                absWorkingDir: repoRoot,
                stdin: {
                    contents: `import { flushSync, hydrate, mount, unmount } from 'svelte';
import { initBridge } from ${JSON.stringify(bridgePath)};
import type { WebviewTransport } from ${JSON.stringify(transportTypesPath)};
import CommitDetails from ${JSON.stringify(componentPath)};
import CommitDetailsApp from ${JSON.stringify(appPath)};
export function hydrateDetails(target: Element, props: Record<string, unknown>): () => void {
    initBridge({ postMessage: () => {}, onMessage: () => () => {} });
    const instance = hydrate(CommitDetails, { target, props });
    flushSync();
    return () => {
        void unmount(instance);
    };
}
export function mountDetails(target: Element, props: Record<string, unknown>): () => void {
    initBridge({ postMessage: () => {}, onMessage: () => () => {} });
    const instance = mount(CommitDetails, { target, props });
    flushSync();
    return () => {
        void unmount(instance);
    };
}
export function mountApp(target: Element, transport: WebviewTransport): () => void {
    initBridge(transport);
    const instance = mount(CommitDetailsApp, { target });
    flushSync();
    return () => {
        void unmount(instance);
    };
}
export function flush(): void {
    flushSync();
}
`,
                    resolveDir: repoRoot,
                    loader: 'ts',
                },
                bundle: true,
                format: 'cjs',
                platform: 'browser',
                outfile: clientOut,
                logLevel: 'silent',
                plugins: [
                    sveltePlugin({
                        compilerOptions: {
                            dev: false,
                            css: 'external',
                        },
                    }),
                ],
            }),
        ]);

        const savedWindow = globalThis.window;
        try {
            Reflect.deleteProperty(globalThis, 'window');
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const ssrMod = require(ssrOut) as { renderSsr: (props: BaseProps) => string };
            ssrHtml = ssrMod.renderSsr(baseProps);
        } finally {
            globalThis.window = savedWindow;
        }

        // eslint-disable-next-line @typescript-eslint/no-require-imports
        clientMod = require(clientOut) as typeof clientMod;
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

describe('CommitDetails hydration', () => {
    it('forwards a description typed into the server-rendered textarea before hydration', () => {
        const target = document.createElement('div');
        target.innerHTML = ssrHtml;
        document.body.appendChild(target);

        const textarea = target.querySelector('textarea');
        expect(textarea).not.toBeNull();
        if (!textarea) {
            return;
        }

        // Simulate the user (or Playwright fill()) typing before hydration runs.
        textarea.value = 'Typed before hydration';
        textarea.selectionStart = 5;
        textarea.selectionEnd = 5;

        const onDescriptionChange = vi.fn();
        const dispose = clientMod.hydrateDetails(target, {
            ...baseProps,
            onDescriptionChange,
        });

        expect(onDescriptionChange).toHaveBeenCalledTimes(1);
        expect(onDescriptionChange).toHaveBeenCalledWith('Typed before hydration', 5, 5);

        dispose();
        target.remove();
    });

    it('does not report a change when nothing was typed before hydration', () => {
        const target = document.createElement('div');
        target.innerHTML = ssrHtml;
        document.body.appendChild(target);

        const onDescriptionChange = vi.fn();
        const dispose = clientMod.hydrateDetails(target, {
            ...baseProps,
            onDescriptionChange,
        });

        expect(onDescriptionChange).not.toHaveBeenCalled();

        dispose();
        target.remove();
    });

    it('supports Ctrl/Shift multi-selection, Escape clear, context menu split, and immutable guard', () => {
        const sampleFiles: JjStatusEntry[] = [
            { path: 'a.txt', status: 'modified' },
            { path: 'b.txt', status: 'added' },
            { path: 'c.txt', status: 'modified' },
        ];
        const target = document.createElement('div');
        document.body.appendChild(target);
        const onOpenDiff = vi.fn();
        const onSplitFiles = vi.fn();

        const dispose = clientMod.mountDetails(target, {
            ...baseProps,
            files: sampleFiles,
            onOpenDiff,
            onSplitFiles,
        });

        try {
            const rows = Array.from(target.querySelectorAll<HTMLButtonElement>('.file-row'));
            expect(rows).toHaveLength(3);

            // Plain click selects row 0 and opens diff
            rows[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
            clientMod.flush();
            expect(onOpenDiff).toHaveBeenCalledTimes(1);
            expect(rows[0].dataset.selected).toBe('true');

            // Shift+click on row 2 selects 0..2 without opening diff
            rows[2].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
            clientMod.flush();
            expect(onOpenDiff).toHaveBeenCalledTimes(1);
            expect(rows.map((r) => r.dataset.selected)).toEqual(['true', 'true', 'true']);

            // Ctrl+click on row 1 toggles row 1 off without opening diff
            rows[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
            clientMod.flush();
            expect(onOpenDiff).toHaveBeenCalledTimes(1);
            expect(rows.map((r) => r.dataset.selected)).toEqual(['true', 'false', 'true']);

            // Right-clicking selected row 0 opens menu preserving selection {'a.txt', 'c.txt'}
            rows[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 50 }));
            clientMod.flush();
            const menu = target.querySelector<HTMLElement>('[data-testid="commit-details-file-context-menu"]');
            expect(menu).not.toBeNull();

            // Escape closes menu first while preserving selection
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            clientMod.flush();
            expect(target.querySelector('[data-testid="commit-details-file-context-menu"]')).toBeNull();
            expect(rows.map((r) => r.dataset.selected)).toEqual(['true', 'false', 'true']);

            // Escape outside textarea clears selection
            rows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            clientMod.flush();
            expect(rows.map((r) => r.dataset.selected)).toEqual(['false', 'false', 'false']);

            // Right-clicking row 1 selects row 1 and ArrowDown + ArrowDown + Enter triggers Split After
            rows[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 50 }));
            clientMod.flush();
            expect(rows[1].dataset.selected).toBe('true');
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
            clientMod.flush();
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
            clientMod.flush();
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            clientMod.flush();
            expect(onSplitFiles).toHaveBeenCalledWith(['b.txt'], 'after');
        } finally {
            dispose();
            target.remove();
        }

        // Immutable commit hides split context menu items while exposing remote file actions
        const immTarget = document.createElement('div');
        document.body.appendChild(immTarget);
        const onCopyRemoteFileUrl = vi.fn();
        const immDispose = clientMod.mountDetails(immTarget, {
            ...baseProps,
            files: sampleFiles,
            isImmutable: true,
            onSplitFiles,
            onCopyRemoteFileUrl,
        });
        try {
            const immRow = immTarget.querySelector<HTMLButtonElement>('.file-row');
            immRow?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
            clientMod.flush();
            const immMenu = immTarget.querySelector('[data-testid="commit-details-file-context-menu"]');
            expect(immMenu).not.toBeNull();
            expect(immMenu?.querySelector('[data-testid="details-split-before"]')).toBeNull();
            expect(immMenu?.querySelector('[data-testid="details-split-after"]')).toBeNull();
            const copyBtn = immMenu?.querySelector<HTMLButtonElement>('[data-testid="details-copy-remote-file-url"]');
            expect(copyBtn).not.toBeNull();
            copyBtn?.click();
            clientMod.flush();
            expect(onCopyRemoteFileUrl).toHaveBeenCalledWith(sampleFiles[0]);
        } finally {
            immDispose();
            immTarget.remove();
        }
    });

    it('intercepts macOS Cmd+W in capture phase, ignores repeats/modifiers/non-mac, and cleans up on unmount (#674)', () => {
        const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(navigator, 'platform');
        const originalUserAgentDescriptor = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
        const setNavigator = (platform: string, userAgent: string): void => {
            Object.defineProperty(navigator, 'platform', { configurable: true, get: () => platform });
            Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => userAgent });
        };

        const sentMessages: unknown[] = [];
        const bubbleSeen: KeyboardEvent[] = [];
        const laterCaptureSeen: KeyboardEvent[] = [];
        const onBubble = (e: KeyboardEvent): void => {
            bubbleSeen.push(e);
        };
        const onLaterCapture = (e: KeyboardEvent): void => {
            laterCaptureSeen.push(e);
        };
        window.addEventListener('keydown', onBubble);

        const target = document.createElement('div');
        document.body.appendChild(target);
        let dispose: (() => void) | undefined;
        try {
            setNavigator('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
            dispose = clientMod.mountApp(target, {
                postMessage: (msg) => {
                    sentMessages.push(msg);
                },
                onMessage: () => () => {},
            });
            window.addEventListener('keydown', onLaterCapture, { capture: true });
            sentMessages.length = 0;

            // Plain Cmd+W on window prevents default, blocks later capture & bubble listeners, sends 1 closePanel
            const macClose = new KeyboardEvent('keydown', { key: 'w', metaKey: true, cancelable: true, bubbles: true });
            window.dispatchEvent(macClose);
            expect(macClose.defaultPrevented).toBe(true);
            expect(laterCaptureSeen).toHaveLength(0);
            expect(bubbleSeen).toHaveLength(0);
            expect(sentMessages).toEqual([expect.objectContaining({ type: 'closePanel' })]);

            // Cmd+W inside textarea also intercepts cleanly
            const ta = document.createElement('textarea');
            target.appendChild(ta);
            const macCloseTa = new KeyboardEvent('keydown', {
                key: 'W',
                metaKey: true,
                cancelable: true,
                bubbles: true,
            });
            ta.dispatchEvent(macCloseTa);
            expect(macCloseTa.defaultPrevented).toBe(true);
            expect(laterCaptureSeen).toHaveLength(0);
            expect(bubbleSeen).toHaveLength(0);
            expect(sentMessages).toHaveLength(2);

            // userAgent-only macOS fallback (empty platform) also intercepts
            setNavigator('', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)');
            const macUaOnly = new KeyboardEvent('keydown', {
                key: 'w',
                metaKey: true,
                cancelable: true,
                bubbles: true,
            });
            window.dispatchEvent(macUaOnly);
            expect(macUaOnly.defaultPrevented).toBe(true);
            expect(laterCaptureSeen).toHaveLength(0);
            expect(bubbleSeen).toHaveLength(0);
            expect(sentMessages).toHaveLength(3);
            setNavigator('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');

            // Repeat suppresses default & propagation without sending extra RPCs
            const macRepeat = new KeyboardEvent('keydown', {
                key: 'w',
                metaKey: true,
                repeat: true,
                cancelable: true,
                bubbles: true,
            });
            window.dispatchEvent(macRepeat);
            expect(macRepeat.defaultPrevented).toBe(true);
            expect(laterCaptureSeen).toHaveLength(0);
            expect(bubbleSeen).toHaveLength(0);
            expect(sentMessages).toHaveLength(3);

            // Already defaultPrevented event passes through without sending closePanel
            const prePrevented = new KeyboardEvent('keydown', {
                key: 'w',
                metaKey: true,
                cancelable: true,
                bubbles: true,
            });
            prePrevented.preventDefault();
            window.dispatchEvent(prePrevented);
            expect(laterCaptureSeen).toHaveLength(1);
            expect(bubbleSeen).toHaveLength(1);
            expect(sentMessages).toHaveLength(3);
            laterCaptureSeen.length = 0;
            bubbleSeen.length = 0;

            // Modifiers, other shortcuts, and IME composition pass through untouched
            const passThroughEvents = [
                new KeyboardEvent('keydown', {
                    key: 'w',
                    metaKey: true,
                    shiftKey: true,
                    cancelable: true,
                    bubbles: true,
                }),
                new KeyboardEvent('keydown', {
                    key: 'w',
                    metaKey: true,
                    altKey: true,
                    cancelable: true,
                    bubbles: true,
                }),
                new KeyboardEvent('keydown', {
                    key: 'w',
                    metaKey: true,
                    ctrlKey: true,
                    cancelable: true,
                    bubbles: true,
                }),
                new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, cancelable: true, bubbles: true }),
                new KeyboardEvent('keydown', { key: 's', metaKey: true, cancelable: true, bubbles: true }),
                new KeyboardEvent('keydown', { key: ',', metaKey: true, cancelable: true, bubbles: true }),
                new KeyboardEvent('keydown', {
                    key: 'w',
                    metaKey: true,
                    isComposing: true,
                    cancelable: true,
                    bubbles: true,
                }),
            ];
            for (const ev of passThroughEvents) {
                window.dispatchEvent(ev);
                expect(ev.defaultPrevented).toBe(false);
            }
            expect(laterCaptureSeen).toHaveLength(passThroughEvents.length);
            expect(bubbleSeen).toHaveLength(passThroughEvents.length);
            expect(sentMessages).toHaveLength(3);

            // Non-macOS passes both Cmd+W and Ctrl+W through untouched
            setNavigator('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64)');
            laterCaptureSeen.length = 0;
            bubbleSeen.length = 0;
            const linuxMeta = new KeyboardEvent('keydown', {
                key: 'w',
                metaKey: true,
                cancelable: true,
                bubbles: true,
            });
            const linuxCtrl = new KeyboardEvent('keydown', {
                key: 'w',
                ctrlKey: true,
                cancelable: true,
                bubbles: true,
            });
            window.dispatchEvent(linuxMeta);
            window.dispatchEvent(linuxCtrl);
            expect(linuxMeta.defaultPrevented).toBe(false);
            expect(linuxCtrl.defaultPrevented).toBe(false);
            expect(laterCaptureSeen).toHaveLength(2);
            expect(bubbleSeen).toHaveLength(2);
            expect(sentMessages).toHaveLength(3);

            // Unmounting removes capture listener cleanly
            setNavigator('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
            laterCaptureSeen.length = 0;
            bubbleSeen.length = 0;
            dispose();
            dispose = undefined;
            clientMod.flush();
            const afterUnmount = new KeyboardEvent('keydown', {
                key: 'w',
                metaKey: true,
                cancelable: true,
                bubbles: true,
            });
            window.dispatchEvent(afterUnmount);
            expect(afterUnmount.defaultPrevented).toBe(false);
            expect(laterCaptureSeen).toHaveLength(1);
            expect(bubbleSeen).toHaveLength(1);
            expect(sentMessages).toHaveLength(3);
        } finally {
            dispose?.();
            window.removeEventListener('keydown', onLaterCapture, { capture: true });
            window.removeEventListener('keydown', onBubble);
            target.remove();
            if (originalPlatformDescriptor) {
                Object.defineProperty(navigator, 'platform', originalPlatformDescriptor);
            } else {
                Reflect.deleteProperty(navigator, 'platform');
            }
            if (originalUserAgentDescriptor) {
                Object.defineProperty(navigator, 'userAgent', originalUserAgentDescriptor);
            } else {
                Reflect.deleteProperty(navigator, 'userAgent');
            }
        }
    });
});
