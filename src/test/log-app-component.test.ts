// @vitest-environment happy-dom
/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import esbuild from 'esbuild';
import sveltePlugin from 'esbuild-svelte';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodeForgeRegistry } from '../core/code-forge-registry';
import { LogViewController } from '../core/controllers/log-view-controller';
import type { HostWatcher, ProcessExecOptions, ProcessResult } from '../core/host/host-system';
import { NodeHostProcess, NodeHostSystem } from '../core/host/node-host-system';
import type { WebviewPostMessageLike } from '../core/host/webview-rpc-dispatcher';
import { JjRepository } from '../core/jj-repository';
import { Uri } from '../core/uri-utils';
import { MockWebviewTransport } from '../core/webview/transport/mock-transport';
import type { WebviewTransport } from '../core/webview/transport/types';
import { FakeHostEnvironment } from './fake-host-environment';
import { buildGraph, ROOT_ID, TestRepo } from './test-repo';
import { createMockLogOutputChannel } from './test-utils';

function createTestBridge(handler: (message: unknown) => Promise<unknown> | unknown): {
    messenger: WebviewPostMessageLike;
    transport: WebviewTransport;
    dispose: () => void;
} {
    const inner = new MockWebviewTransport();
    const messenger: WebviewPostMessageLike = {
        postMessage: (message: unknown) => {
            inner.simulateIncomingMessage(message);
        },
    };
    const transport: WebviewTransport = {
        postMessage: (message: unknown) => {
            void handler(message);
        },
        onMessage: (listener) => inner.onMessage(listener),
        dispose: () => inner.dispose(),
    };
    return {
        messenger,
        transport,
        dispose: () => inner.dispose(),
    };
}

interface ClientModule {
    mountLogApp: (target: Element, transport: WebviewTransport) => () => void;
}

let clientMod: ClientModule;
let buildTmpDir = '';

beforeAll(async () => {
    buildTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-view-log-app-component-'));
    const clientOut = path.join(buildTmpDir, 'client.cjs');
    const repoRoot = path.resolve(__dirname, '../..');
    const componentPath = path.resolve(__dirname, '../core/webview/log/LogApp.svelte');
    const bridgePath = path.resolve(__dirname, '../core/webview/transport/bridge.svelte.ts');
    const transportTypesPath = path.resolve(__dirname, '../core/webview/transport/types.ts');

    await esbuild.build({
        absWorkingDir: repoRoot,
        stdin: {
            contents: `import { flushSync, mount, unmount } from 'svelte';
import { initBridge } from ${JSON.stringify(bridgePath)};
import type { WebviewTransport } from ${JSON.stringify(transportTypesPath)};
import LogApp from ${JSON.stringify(componentPath)};
export function mountLogApp(target: Element, transport: WebviewTransport): () => void {
    initBridge(transport);
    const instance = mount(LogApp, { target });
    flushSync();
    return () => {
        void unmount(instance);
    };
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
    });

    const requireCjs = Module.createRequire(__filename);
    clientMod = requireCjs(clientOut) as ClientModule;
});

afterAll(() => {
    if (buildTmpDir) {
        fs.rmSync(buildTmpDir, { recursive: true, force: true });
    }
});

describe('LogApp Client Component Lifecycle with LogViewController', () => {
    it('transitions from loading -> no-repo -> error -> loaded commits -> no-repo', async () => {
        const brokenRepo = new TestRepo();
        const validRepo = new TestRepo();
        const target = document.createElement('div');
        document.body.appendChild(target);

        let controller: LogViewController | undefined;
        let brokenJjRepo: JjRepository | undefined;
        let validJjRepo: JjRepository | undefined;
        let unmountApp: (() => void) | undefined;

        const bridge = createTestBridge(async (msg) => {
            if (controller) {
                await controller.handleMessage(msg);
            }
        });

        try {
            brokenRepo.init();
            validRepo.init();
            validRepo.writeFile('readme.md', '# hello\n');
            validRepo.describe('feat: live component commit');

            const fakeHost = new FakeHostEnvironment();
            const registry = new CodeForgeRegistry();
            const outputChannel = createMockLogOutputChannel({
                appendLine: () => {},
            });

            brokenJjRepo = new JjRepository(
                Uri.file(brokenRepo.path),
                path.join(brokenRepo.path, '.jj', 'repo'),
                registry,
                outputChannel,
                fakeHost,
                '/non/existent/jj-binary',
            );
            await brokenJjRepo.watcher.dispose();

            validJjRepo = new JjRepository(
                Uri.file(validRepo.path),
                path.join(validRepo.path, '.jj', 'repo'),
                registry,
                outputChannel,
                fakeHost,
            );
            await validJjRepo.watcher.dispose();

            // 1. Start with no repository (undefined)
            controller = new LogViewController(undefined, fakeHost, {
                messenger: bridge.messenger,
                logger: outputChannel,
            });

            unmountApp = clientMod.mountLogApp(target, bridge.transport);

            // Wait for webviewLoaded -> refresh -> no-repo state
            await expect
                .poll(() => target.querySelector('[data-testid="log-no-repo-state"]')?.textContent ?? '')
                .toContain('No Jujutsu repository found in this workspace.');
            expect(target.querySelector('.loading-state')).toBeNull();

            // 2. Attach broken repository whose jj binary fails -> error state, exits loading
            controller.repository = brokenJjRepo;

            await expect
                .poll(() => target.querySelector('[data-testid="log-error-state"]')?.textContent ?? '')
                .toContain('Unable to load Jujutsu log');
            expect(target.querySelector('[data-testid="log-no-repo-state"]')).toBeNull();
            expect(target.querySelector('.loading-state')).toBeNull();

            // 3. Attach valid TestRepo -> clears error state and renders commit graph
            controller.repository = validJjRepo;

            await expect.poll(() => target.textContent ?? '').toContain('feat: live component commit');
            expect(target.querySelector('[data-testid="log-error-state"]')).toBeNull();
            expect(target.querySelector('[data-testid="log-no-repo-state"]')).toBeNull();
            expect(target.querySelector('.commit-graph')).not.toBeNull();

            // 4. Detach repository -> returns cleanly to no-repo empty state
            controller.repository = undefined;

            await expect
                .poll(() => target.querySelector('[data-testid="log-no-repo-state"]')?.textContent ?? '')
                .toContain('No Jujutsu repository found in this workspace.');
            expect(target.querySelector('.commit-graph')).toBeNull();
        } finally {
            unmountApp?.();
            bridge.dispose();
            controller?.dispose();
            await brokenJjRepo?.dispose();
            await validJjRepo?.dispose();
            await brokenRepo.dispose();
            await validRepo.dispose();
            target.remove();
        }
    });

    it('keeps loading state visible until initial attached-repo refresh settles without flashing empty CommitGraph', async () => {
        const target = document.createElement('div');
        document.body.appendChild(target);

        let validRepo: TestRepo | undefined;
        let validJjRepo: JjRepository | undefined;
        let controller: LogViewController | undefined;
        let unmountApp: (() => void) | undefined;
        let releaseLogExec: (() => void) | undefined;

        const bridge = createTestBridge(async (msg) => {
            if (controller) {
                await controller.handleMessage(msg);
            }
        });

        try {
            validRepo = new TestRepo();
            validRepo.init();
            validRepo.writeFile('readme.md', '# deferred\n');
            validRepo.describe('feat: deferred settled commit');

            let notifyLogStarted!: () => void;
            const logStarted = new Promise<void>((resolve) => {
                notifyLogStarted = resolve;
            });
            const deferredLogExec = new Promise<void>((resolve) => {
                releaseLogExec = resolve;
            });
            let blockNextLog = true;

            class DeferredLogProcess extends NodeHostProcess {
                override async execFile(
                    file: string,
                    args: readonly string[],
                    options?: ProcessExecOptions,
                ): Promise<ProcessResult> {
                    if (blockNextLog && args.includes('log')) {
                        blockNextLog = false;
                        notifyLogStarted();
                        await deferredLogExec;
                    }
                    return super.execFile(file, args, options);
                }
            }

            const noopWatcher: HostWatcher = {
                watch: async () => ({ unsubscribe: async () => {} }),
            };
            const deferredHost = new FakeHostEnvironment(
                new NodeHostSystem({
                    process: new DeferredLogProcess(),
                    watcher: noopWatcher,
                }),
            );
            const registry = new CodeForgeRegistry();
            const outputChannel = createMockLogOutputChannel({
                appendLine: () => {},
            });

            validJjRepo = new JjRepository(
                Uri.file(validRepo.path),
                path.join(validRepo.path, '.jj', 'repo'),
                registry,
                outputChannel,
                deferredHost,
            );
            await validJjRepo.watcher.dispose();

            const postedUpdates: unknown[] = [];
            const trackedMessenger: WebviewPostMessageLike = {
                postMessage: (message: unknown) => {
                    if (
                        typeof message === 'object' &&
                        message !== null &&
                        'type' in message &&
                        message.type === 'update'
                    ) {
                        postedUpdates.push(message);
                    }
                    bridge.messenger.postMessage(message);
                },
            };

            controller = new LogViewController(validJjRepo, deferredHost, {
                messenger: trackedMessenger,
                logger: outputChannel,
            });

            unmountApp = clientMod.mountLogApp(target, bridge.transport);

            // Wait until initial refresh reaches jj log (after webviewLoaded/getState + isValid)
            await logStarted;

            // Unsettled initial refresh must keep loading-state visible without an empty CommitGraph flash
            expect(postedUpdates).toEqual([]);
            expect(target.querySelector('.loading-state')).not.toBeNull();
            expect(target.querySelector('.commit-graph')).toBeNull();
            expect(target.querySelector('[data-testid="log-no-repo-state"]')).toBeNull();

            releaseLogExec?.();
            await expect.poll(() => target.textContent ?? '').toContain('feat: deferred settled commit');
            expect(target.querySelector('.loading-state')).toBeNull();
            expect(target.querySelector('.commit-graph')).not.toBeNull();
            expect(postedUpdates).toHaveLength(1);
        } finally {
            releaseLogExec?.();
            unmountApp?.();
            bridge.dispose();
            controller?.dispose();
            await validJjRepo?.dispose();
            await validRepo?.dispose();
            target.remove();
        }
    });

    it('renders root() for the root commit and selects it without opening commit details', async () => {
        const target = document.createElement('div');
        document.body.appendChild(target);

        let validRepo: TestRepo | undefined;
        let validJjRepo: JjRepository | undefined;
        let controller: LogViewController | undefined;
        let unmountApp: (() => void) | undefined;

        const bridge = createTestBridge(async (msg) => {
            if (controller) {
                await controller.handleMessage(msg);
            }
        });

        try {
            validRepo = new TestRepo();
            validRepo.init();
            validRepo.writeFile('readme.md', '# root-test\n');
            validRepo.describe('feat: normal commit');
            validRepo.config('revsets.log', 'all()');

            const noopWatcher: HostWatcher = {
                watch: async () => ({ unsubscribe: async () => {} }),
            };
            const fakeHost = new FakeHostEnvironment(new NodeHostSystem({ watcher: noopWatcher }));
            const registry = new CodeForgeRegistry();
            const outputChannel = createMockLogOutputChannel({
                appendLine: () => {},
            });

            validJjRepo = new JjRepository(
                Uri.file(validRepo.path),
                path.join(validRepo.path, '.jj', 'repo'),
                registry,
                outputChannel,
                fakeHost,
            );
            await validJjRepo.watcher.dispose();
            await validJjRepo.activeRefresh;

            controller = new LogViewController(validJjRepo, fakeHost, {
                messenger: bridge.messenger,
                logger: outputChannel,
            });

            unmountApp = clientMod.mountLogApp(target, bridge.transport);

            await expect.poll(() => target.textContent ?? '').toContain('feat: normal commit');

            const rootRow = target.querySelector<HTMLElement>(`.commit-row[data-change-id="${ROOT_ID}"]`);
            expect(rootRow).not.toBeNull();
            expect(rootRow?.querySelector('.commit-desc')?.textContent?.trim()).toBe('root()');
            expect(rootRow?.textContent).not.toContain('(empty)');
            expect(rootRow?.textContent).not.toContain('(no description)');

            rootRow?.click();
            await expect.poll(() => controller?.selectedCommitIds ?? []).toEqual([ROOT_ID]);
            expect(fakeHost.nav.commitDetailsOpened).toHaveLength(0);

            const normalRow = Array.from(target.querySelectorAll<HTMLElement>('.commit-row')).find((el) =>
                el.textContent?.includes('feat: normal commit'),
            );
            expect(normalRow).toBeDefined();
            normalRow?.click();
            await expect.poll(() => fakeHost.nav.commitDetailsOpened.length).toBe(1);
            expect(fakeHost.nav.commitDetailsOpened[0]?.changeId).toBe(normalRow?.getAttribute('data-change-id'));
        } finally {
            unmountApp?.();
            bridge.dispose();
            controller?.dispose();
            await validJjRepo?.dispose();
            await validRepo?.dispose();
            target.remove();
        }
    });

    it('lifts hover state by commit_id, distinguishes divergent copies, syncs on scroll, and clears on exit (#597)', async () => {
        const target = document.createElement('div');
        document.body.appendChild(target);

        let testRepo: TestRepo | undefined;
        let jjRepo: JjRepository | undefined;
        let controller: LogViewController | undefined;
        let unmountApp: (() => void) | undefined;

        const originalElementFromPointDescriptor = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
        const originalHiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
        const originalRafDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
        const originalCancelRafDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
        const originalResizeObserverDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');

        const bridge = createTestBridge(async (msg) => {
            if (controller) {
                await controller.handleMessage(msg);
            }
        });

        try {
            testRepo = new TestRepo();
            testRepo.init();
            const nodes = await buildGraph(testRepo, [
                { label: 'base', description: 'feat: base commit' },
                { label: 'divTarget', parents: ['base'], description: 'feat: divergent one' },
            ]);
            testRepo.describe('feat: divergent copy A', nodes.divTarget.changeId);
            const prevOpId = cp
                .execFileSync('jj', ['--no-pager', 'op', 'log', '--no-graph', '-n', '2', '-T', 'id ++ "\\n"'], {
                    cwd: testRepo.path,
                    encoding: 'utf8',
                })
                .trim()
                .split('\n')[1];
            cp.execFileSync(
                'jj',
                [
                    '--no-pager',
                    '--at-op',
                    prevOpId,
                    'describe',
                    '-r',
                    nodes.divTarget.changeId,
                    '-m',
                    'feat: divergent copy B',
                ],
                { cwd: testRepo.path },
            );
            testRepo.config('revsets.log', 'all()');

            const pendingRafs = new Map<number, FrameRequestCallback>();
            let nextRafId = 1;
            Object.defineProperty(globalThis, 'requestAnimationFrame', {
                configurable: true,
                writable: true,
                value: (cb: FrameRequestCallback): number => {
                    const id = nextRafId++;
                    pendingRafs.set(id, cb);
                    return id;
                },
            });
            Object.defineProperty(globalThis, 'cancelAnimationFrame', {
                configurable: true,
                writable: true,
                value: (id: number): void => {
                    pendingRafs.delete(id);
                },
            });
            const flushRafs = (): void => {
                const callbacks = Array.from(pendingRafs.values());
                pendingRafs.clear();
                for (const cb of callbacks) {
                    cb(performance.now());
                }
            };

            const resizeCallbacks: ResizeObserverCallback[] = [];
            let disconnectCount = 0;
            class MockResizeObserver {
                constructor(callback: ResizeObserverCallback) {
                    resizeCallbacks.push(callback);
                }
                observe(): void {}
                unobserve(): void {}
                disconnect(): void {
                    disconnectCount++;
                }
            }
            Object.defineProperty(globalThis, 'ResizeObserver', {
                configurable: true,
                writable: true,
                value: MockResizeObserver,
            });

            const noopWatcher: HostWatcher = {
                watch: async () => ({ unsubscribe: async () => {} }),
            };
            const fakeHost = new FakeHostEnvironment(new NodeHostSystem({ watcher: noopWatcher }));
            const registry = new CodeForgeRegistry();
            const outputChannel = createMockLogOutputChannel({
                appendLine: () => {},
            });

            jjRepo = new JjRepository(
                Uri.file(testRepo.path),
                path.join(testRepo.path, '.jj', 'repo'),
                registry,
                outputChannel,
                fakeHost,
            );
            await jjRepo.watcher.dispose();
            await jjRepo.activeRefresh;

            controller = new LogViewController(jjRepo, fakeHost, {
                messenger: bridge.messenger,
                logger: outputChannel,
            });

            unmountApp = clientMod.mountLogApp(target, bridge.transport);

            await expect.poll(() => target.textContent ?? '').toContain('feat: divergent copy A');
            await expect.poll(() => target.textContent ?? '').toContain('feat: divergent copy B');
            await expect.poll(() => resizeCallbacks.length).toBeGreaterThanOrEqual(1);

            const rows = Array.from(target.querySelectorAll<HTMLElement>('.commit-row'));
            const divRowA = rows.find((el) => el.textContent?.includes('feat: divergent copy A'));
            const divRowB = rows.find((el) => el.textContent?.includes('feat: divergent copy B'));
            const baseRow = rows.find((el) => el.textContent?.includes('feat: base commit'));
            const scrollContainer = target.querySelector<HTMLElement>('.scroll-container');
            expect(divRowA).toBeDefined();
            expect(divRowB).toBeDefined();
            expect(baseRow).toBeDefined();
            expect(scrollContainer).not.toBeNull();
            if (!divRowA || !divRowB || !baseRow || !scrollContainer) {
                throw new Error('Expected divergent rows, base row, and scroll container to be rendered');
            }

            const commitIdA = divRowA.getAttribute('data-commit-id');
            const commitIdB = divRowB.getAttribute('data-commit-id');
            expect(commitIdA).toBeTruthy();
            expect(commitIdB).toBeTruthy();
            expect(commitIdA).not.toBe(commitIdB);
            expect(divRowA.getAttribute('data-change-id')?.split('/')[0]).toBe(
                divRowB.getAttribute('data-change-id')?.split('/')[0],
            );

            // 1. Hovering divergent copy A highlights ONLY copy A (not copy B) and shows .hover-actions
            divRowA.dispatchEvent(new MouseEvent('mouseenter', { clientX: 50, clientY: 20, bubbles: false }));
            await expect.poll(() => target.querySelectorAll('.commit-row[data-hovered="true"]').length).toBe(1);
            expect(divRowA.getAttribute('data-hovered')).toBe('true');
            expect(divRowB.getAttribute('data-hovered')).toBe('false');
            expect(divRowA.querySelector('.hover-actions')).not.toBeNull();
            expect(divRowB.querySelector('.hover-actions')).toBeNull();

            // 2. Hovering divergent copy B moves single hover strictly to copy B
            divRowB.dispatchEvent(new MouseEvent('mouseenter', { clientX: 50, clientY: 48, bubbles: false }));
            await expect.poll(() => divRowB.getAttribute('data-hovered')).toBe('true');
            expect(target.querySelectorAll('.commit-row[data-hovered="true"]')).toHaveLength(1);
            expect(divRowA.getAttribute('data-hovered')).toBe('false');

            // 3. rAF-throttled scroll sync + ResizeObserver shrink clears hover AND lastPointerPos
            let currentHeight = 200;
            Object.defineProperties(scrollContainer, {
                clientLeft: { configurable: true, get: () => 0 },
                clientTop: { configurable: true, get: () => 0 },
                clientWidth: { configurable: true, get: () => 400 },
                clientHeight: { configurable: true, get: () => currentHeight },
            });
            scrollContainer.getBoundingClientRect = () => ({
                left: 0,
                top: 0,
                right: 400,
                bottom: currentHeight,
                width: 400,
                height: currentHeight,
                x: 0,
                y: 0,
                toJSON: () => ({}),
            });

            let hitElement: Element | null = baseRow;
            Object.defineProperty(document, 'elementFromPoint', {
                configurable: true,
                writable: true,
                value: () => hitElement,
            });

            divRowA.dispatchEvent(new MouseEvent('mousemove', { clientX: 60, clientY: 120, bubbles: true }));
            await expect.poll(() => divRowA.getAttribute('data-hovered')).toBe('true');

            // Coalesce multiple scroll events into a single rAF callback
            scrollContainer.dispatchEvent(new Event('scroll'));
            scrollContainer.dispatchEvent(new Event('scroll'));
            expect(pendingRafs.size).toBe(1);
            flushRafs();
            await expect.poll(() => baseRow.getAttribute('data-hovered')).toBe('true');
            expect(divRowA.getAttribute('data-hovered')).toBe('false');
            expect(target.querySelectorAll('.commit-row[data-hovered="true"]')).toHaveLength(1);

            // Scroll when elementFromPoint returns null clears hover
            hitElement = null;
            scrollContainer.dispatchEvent(new Event('scroll'));
            flushRafs();
            await expect.poll(() => target.querySelectorAll('.commit-row[data-hovered="true"]').length).toBe(0);

            // ResizeObserver callback shrinks container so lastPointerPos.y (120) falls outside clientHeight (80);
            // expanding back to 200 and scrolling must NOT resurrect stale hover.
            hitElement = baseRow;
            divRowA.dispatchEvent(new MouseEvent('mousemove', { clientX: 60, clientY: 120, bubbles: true }));
            await expect.poll(() => divRowA.getAttribute('data-hovered')).toBe('true');
            currentHeight = 80;
            const latestResizeCb = resizeCallbacks[resizeCallbacks.length - 1];
            expect(latestResizeCb).toBeDefined();
            latestResizeCb?.([], new MockResizeObserver(() => {}));
            expect(pendingRafs.size).toBe(1);
            flushRafs();
            await expect.poll(() => target.querySelectorAll('.commit-row[data-hovered="true"]').length).toBe(0);
            currentHeight = 200;
            scrollContainer.dispatchEvent(new Event('scroll'));
            flushRafs();
            expect(target.querySelectorAll('.commit-row[data-hovered="true"]')).toHaveLength(0);

            // 4. Exit events cancel pending rAF AND clear lastPointerPos so subsequent scroll cannot resurrect hover
            const exitCases: Array<{ name: string; trigger: () => void }> = [
                { name: 'window blur', trigger: () => window.dispatchEvent(new Event('blur')) },
                { name: 'document mouseleave', trigger: () => document.dispatchEvent(new MouseEvent('mouseleave')) },
                {
                    name: 'scrollContainer mouseleave',
                    trigger: () => scrollContainer.dispatchEvent(new MouseEvent('mouseleave')),
                },
                {
                    name: 'visibilitychange hidden',
                    trigger: () => {
                        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
                        document.dispatchEvent(new Event('visibilitychange'));
                    },
                },
            ];
            for (const exitCase of exitCases) {
                Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
                divRowA.dispatchEvent(new MouseEvent('mouseenter', { clientX: 50, clientY: 20, bubbles: false }));
                await expect.poll(() => divRowA.getAttribute('data-hovered')).toBe('true');
                scrollContainer.dispatchEvent(new Event('scroll'));
                expect(pendingRafs.size).toBe(1);
                exitCase.trigger();
                expect(pendingRafs.size, exitCase.name).toBe(0);
                await expect.poll(() => target.querySelectorAll('.commit-row[data-hovered="true"]').length).toBe(0);
                scrollContainer.dispatchEvent(new Event('scroll'));
                flushRafs();
                expect(target.querySelectorAll('.commit-row[data-hovered="true"]'), exitCase.name).toHaveLength(0);
            }

            // visibilitychange with hidden === false must NOT clear hover
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
            divRowA.dispatchEvent(new MouseEvent('mouseenter', { clientX: 50, clientY: 20, bubbles: false }));
            await expect.poll(() => divRowA.getAttribute('data-hovered')).toBe('true');
            document.dispatchEvent(new Event('visibilitychange'));
            expect(divRowA.getAttribute('data-hovered')).toBe('true');

            // 5. Drag start clears hover and cancels pending rAF; Escape re-syncs from lastPointerPos
            scrollContainer.dispatchEvent(new Event('scroll'));
            expect(pendingRafs.size).toBe(1);
            divRowA.dispatchEvent(
                new MouseEvent('pointerdown', { button: 0, clientX: 50, clientY: 20, bubbles: true }),
            );
            window.dispatchEvent(new MouseEvent('pointermove', { clientX: 60, clientY: 20, bubbles: true }));
            await expect.poll(() => target.querySelectorAll('.commit-row[data-hovered="true"]').length).toBe(0);
            expect(pendingRafs.size).toBe(0);
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await expect.poll(() => pendingRafs.size).toBeGreaterThanOrEqual(1);
            flushRafs();
            await expect.poll(() => baseRow.getAttribute('data-hovered')).toBe('true');

            // 6. update RPC removing the hovered commit prunes hoveredCommitId and schedules re-sync
            const updatedBaseCommit = controller.commits.find((c) => c.description.includes('feat: base commit'));
            expect(updatedBaseCommit).toBeDefined();
            if (!updatedBaseCommit) {
                throw new Error('Expected base commit in controller.commits');
            }
            bridge.messenger.postMessage({
                type: 'update',
                payload: {
                    commits: [
                        {
                            ...updatedBaseCommit,
                            commit_id: 'f'.repeat(40),
                            description: 'feat: replaced base commit',
                        },
                    ],
                    hasRepository: true,
                },
            });
            await expect.poll(() => target.textContent ?? '').toContain('feat: replaced base commit');
            expect(pendingRafs.size).toBeGreaterThanOrEqual(1);
            hitElement = null;
            flushRafs();
            await expect.poll(() => target.querySelectorAll('.commit-row[data-hovered="true"]').length).toBe(0);

            unmountApp();
            unmountApp = undefined;
            expect(disconnectCount).toBeGreaterThanOrEqual(1);
        } finally {
            if (originalRafDescriptor) {
                Object.defineProperty(globalThis, 'requestAnimationFrame', originalRafDescriptor);
            } else {
                Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
            }
            if (originalCancelRafDescriptor) {
                Object.defineProperty(globalThis, 'cancelAnimationFrame', originalCancelRafDescriptor);
            } else {
                Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
            }
            if (originalResizeObserverDescriptor) {
                Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserverDescriptor);
            } else {
                Reflect.deleteProperty(globalThis, 'ResizeObserver');
            }
            if (originalElementFromPointDescriptor) {
                Object.defineProperty(document, 'elementFromPoint', originalElementFromPointDescriptor);
            } else {
                Reflect.deleteProperty(document, 'elementFromPoint');
            }
            if (originalHiddenDescriptor) {
                Object.defineProperty(document, 'hidden', originalHiddenDescriptor);
            } else {
                Reflect.deleteProperty(document, 'hidden');
            }
            unmountApp?.();
            bridge.dispose();
            controller?.dispose();
            await jjRepo?.dispose();
            await testRepo?.dispose();
            target.remove();
        }
    });
});
