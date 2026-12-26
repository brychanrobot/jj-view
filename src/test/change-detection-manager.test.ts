/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type Mock, type MockInstance, vi } from 'vitest';
import { ChangeDetectionManager } from '../core/change-detection-manager';
import { DirectoryWatcher } from '../core/directory-watcher';
import { NodeHostSystem } from '../core/host/node-host-system';
import { JjService, NO_OP_LOGGER } from '../core/jj-service';
import type { Poller } from '../core/poller';
import { Uri } from '../core/uri-utils';
import type { LoggerChannel } from '../utils/output-channel';
import { FakeHostEnvironment } from './fake-host-environment';
import { TestRepo } from './test-repo';
import { accessPrivate, createMockLogOutputChannel, setPrivate } from './test-utils';

describe('ChangeDetectionManager', () => {
    let repo: TestRepo;
    let jj: JjService;
    let host: FakeHostEnvironment;
    let changeManager: ChangeDetectionManager | undefined;
    let outputChannel: LoggerChannel;
    let triggerRefreshSpy: Mock<
        (event: { forceSnapshot: boolean; reason: string; skipIfOpUnchanged?: boolean }) => Promise<void>
    >;

    beforeEach(async () => {
        repo = new TestRepo();
        repo.init();

        jj = new JjService(repo.path, NO_OP_LOGGER);
        host = new FakeHostEnvironment(new NodeHostSystem());

        outputChannel = createMockLogOutputChannel({
            appendLine: vi.fn(),
        });

        triggerRefreshSpy = vi.fn().mockImplementation(() => Promise.resolve());

        // Default config: polling
        host.config.set('fileWatcherMode', 'polling');
    });

    afterEach(async () => {
        // Dispose manager first to stop watchers
        if (changeManager) {
            await changeManager.dispose();
            changeManager = undefined;
        }

        vi.clearAllMocks();
    });

    const waitForLog = async (pattern: string) => {
        await vi.waitFor(
            () => {
                const infoCalls = (outputChannel.info as Mock).mock.calls;
                const debugCalls = (outputChannel.debug as Mock).mock.calls;
                const errorCalls = (outputChannel.error as Mock).mock.calls;
                const calls = [...infoCalls, ...debugCalls, ...errorCalls];
                const found = calls.some((call) => call[0].includes(pattern));
                if (!found) {
                    throw new Error(`Log pattern "${pattern}" not found`);
                }
            },
            { timeout: 10000, interval: 50 },
        );
    };

    describe('Polling Logic (Fake Timers)', () => {
        let watcherStartSpy: MockInstance;

        beforeEach(() => {
            vi.useFakeTimers();
            // Suppress native watcher start for polling tests
            // We want to test logic, not integration here
            watcherStartSpy = vi.spyOn(DirectoryWatcher.prototype, 'start').mockResolvedValue();
        });

        afterEach(() => {
            watcherStartSpy.mockRestore();
            vi.clearAllTimers();
            vi.useRealTimers();
        });

        it('starts in polling mode by default and respects 5s gap after resolution', async () => {
            let resolveRefresh!: (value: void | PromiseLike<void>) => void;
            const refreshPromise = new Promise<void>((resolve) => {
                resolveRefresh = resolve;
            });

            triggerRefreshSpy.mockReturnValue(refreshPromise);

            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // 1. Initial 5s wait
            await vi.advanceTimersByTimeAsync(5000);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(1);

            // 2. Wait another 5s while refresh is still pending
            await vi.advanceTimersByTimeAsync(5000);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(1); // Should NOT have called again

            // 3. Resolve the refresh
            resolveRefresh();
            await vi.runAllTicks(); // Process promise resolution

            // Should NOT call immediately upon resolution
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(1);

            // 4. Wait 5s AFTER resolution
            await vi.advanceTimersByTimeAsync(5000);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(2); // Now it should have called again
        });

        it('pauses polling when inactive and resumes when active', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // 1. Initially active, wait for first poll (5s interval)
            await vi.advanceTimersByTimeAsync(5000);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(1);

            // 2. Set inactive
            host.ui.setActive(false);

            // Wait 5.1s, should NOT call refresh (paused)
            await vi.advanceTimersByTimeAsync(5100);

            expect(triggerRefreshSpy).toHaveBeenCalledTimes(1);

            // 3. Set active
            host.ui.setActive(true);

            // Wait for the immediate (10ms) poll to trigger
            await vi.advanceTimersByTimeAsync(100);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(2);

            // Wait another 5.1s to verify polling continues
            await vi.advanceTimersByTimeAsync(5100);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(3);
        });

        it('triggers active refresh with forceSnapshot: true and throttles within 10s', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            triggerRefreshSpy.mockClear();

            // 1. Window becomes active -> triggers active refresh
            host.ui.setActive(true);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(1);
            expect(triggerRefreshSpy).toHaveBeenCalledWith({
                forceSnapshot: true,
                reason: 'active refresh',
            });

            // 2. Immediate active event again -> throttled
            host.ui.setActive(true);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(1);

            // 3. Advance time by 5s (still within 10s throttle)
            await vi.advanceTimersByTimeAsync(5000);
            host.ui.setActive(true);
            // Poller may have fired once for the 5s interval, but active refresh shouldn't fire again
            const activeCalls = triggerRefreshSpy.mock.calls.filter((c) => c[0].reason === 'active refresh');
            expect(activeCalls).toHaveLength(1);

            // 4. Advance time by another 6s (total 11s > 10s) -> should trigger active refresh again
            await vi.advanceTimersByTimeAsync(6000);
            host.ui.setActive(true);
            const activeCallsAfter11s = triggerRefreshSpy.mock.calls.filter((c) => c[0].reason === 'active refresh');
            expect(activeCallsAfter11s).toHaveLength(2);
        });

        it('triggers throttled active refresh in watch mode', async () => {
            host.config.set('fileWatcherMode', 'watch');
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            triggerRefreshSpy.mockClear();

            // Window becoming active should trigger active refresh even in watch mode
            host.ui.setActive(true);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(1);
            expect(triggerRefreshSpy).toHaveBeenCalledWith({
                forceSnapshot: true,
                reason: 'active refresh',
            });

            // Window becoming active again immediately should be throttled
            host.ui.setActive(true);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(1);

            // Advance by 11s -> bypass throttle
            await vi.advanceTimersByTimeAsync(11000);
            host.ui.setActive(true);
            expect(triggerRefreshSpy).toHaveBeenCalledTimes(2);
        });

        it('defers active refresh when writes are active or recent', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            triggerRefreshSpy.mockClear();

            // Simulate recent write operation
            setPrivate(changeManager, 'lastExternalOpTime', Date.now());

            // Window becoming active should defer refresh rather than dropping or running immediately
            host.ui.setActive(true);
            expect(triggerRefreshSpy).not.toHaveBeenCalled();

            // Fast forward past the 500ms deferral timeout
            await vi.advanceTimersByTimeAsync(600);
            expect(triggerRefreshSpy).toHaveBeenCalledWith({
                forceSnapshot: true,
                reason: 'deferred watcher event',
            });
        });

        it('triggers refresh on file save (Host document save event)', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // Simulate host save event
            host.documents.fireDidSaveDocument(Uri.file(path.join(repo.path, 'test.txt')));

            expect(triggerRefreshSpy).toHaveBeenCalledWith({
                forceSnapshot: true,
                reason: 'file saved',
                skipIfOpUnchanged: true,
            });
        });

        it('emits ignore file saved without skipIfOpUnchanged for ignore config files', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            host.documents.fireDidSaveDocument(Uri.file(path.join(repo.path, '.gitignore')));
            host.documents.fireDidSaveDocument(Uri.file(path.join(repo.path, 'sub', '.jjignore')));
            host.documents.fireDidSaveDocument(Uri.file(path.join(repo.path, '.git', 'info', 'exclude')));

            expect(triggerRefreshSpy).toHaveBeenNthCalledWith(1, {
                forceSnapshot: true,
                reason: 'ignore file saved',
            });
            expect(triggerRefreshSpy).toHaveBeenNthCalledWith(2, {
                forceSnapshot: true,
                reason: 'ignore file saved',
            });
            expect(triggerRefreshSpy).toHaveBeenNthCalledWith(3, {
                forceSnapshot: true,
                reason: 'ignore file saved',
            });
        });

        it('ignores file save events for non-file schemes, .jj internal files, and files outside workspace', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // 1. Non-file scheme
            host.documents.fireDidSaveDocument(Uri.parse('untitled:Untitled-1'));
            expect(triggerRefreshSpy).not.toHaveBeenCalled();

            // 2. Internal .jj file
            host.documents.fireDidSaveDocument(Uri.file(path.join(repo.path, '.jj', 'repo', 'op_heads', 'head1')));
            expect(triggerRefreshSpy).not.toHaveBeenCalled();

            // 3. File outside workspace
            host.documents.fireDidSaveDocument(Uri.file(path.join(repo.path, '..', 'outside.txt')));
            expect(triggerRefreshSpy).not.toHaveBeenCalled();
        });

        it('matches saves with Windows drive-letter case differences and ..-prefixed filenames while rejecting cross-drive and prefix collisions (#575)', () => {
            host.system = { ...host.system, platform: 'win32' };
            changeManager = new ChangeDetectionManager('C:\\repo', jj, outputChannel, triggerRefreshSpy, host);

            host.documents.fireDidSaveDocument(Uri.from({ scheme: 'file', path: '/c:/repo/a.txt' }));
            host.documents.fireDidSaveDocument(Uri.from({ scheme: 'file', path: '/c:/repo/..notes.txt' }));
            host.documents.fireDidSaveDocument(Uri.from({ scheme: 'file', path: '/d:/repo/a.txt' }));
            host.documents.fireDidSaveDocument(Uri.from({ scheme: 'file', path: '/c:/repo-other/a.txt' }));

            expect(triggerRefreshSpy).toHaveBeenCalledTimes(2);
            expect(triggerRefreshSpy).toHaveBeenNthCalledWith(1, {
                forceSnapshot: true,
                reason: 'file saved',
                skipIfOpUnchanged: true,
            });
            expect(triggerRefreshSpy).toHaveBeenNthCalledWith(2, {
                forceSnapshot: true,
                reason: 'file saved',
                skipIfOpUnchanged: true,
            });
        });

        it.skipIf(process.platform === 'win32')(
            'matches saves through symlinked workspaceRoot while ignoring .jj and external files (#575)',
            async () => {
                const symlinkParent = await fs.mkdtemp(path.join(path.dirname(repo.path), 'jj-sym-'));
                let symJj: JjService | undefined;

                try {
                    const symlinkRoot = path.join(symlinkParent, 'ws-link');
                    await fs.symlink(repo.path, symlinkRoot);
                    symJj = new JjService(symlinkRoot, NO_OP_LOGGER);
                    changeManager = new ChangeDetectionManager(
                        symlinkRoot,
                        symJj,
                        outputChannel,
                        triggerRefreshSpy,
                        host,
                    );

                    // Save using real path when workspaceRoot is a symlink
                    host.documents.fireDidSaveDocument(Uri.file(path.join(repo.path, 'real.txt')));
                    await vi.waitFor(() => {
                        expect(triggerRefreshSpy).toHaveBeenCalledWith({
                            forceSnapshot: true,
                            reason: 'file saved',
                            skipIfOpUnchanged: true,
                        });
                    });

                    // Track actual async realpath calls so negative assertions wait for real I/O completion
                    triggerRefreshSpy.mockClear();
                    const realpathCalls: Promise<string>[] = [];
                    const origRealpath = host.system.fs.realpath.bind(host.system.fs);
                    host.system = {
                        ...host.system,
                        fs: {
                            ...host.system.fs,
                            realpath: (p: string) => {
                                const promise = origRealpath(p);
                                realpathCalls.push(promise);
                                return promise;
                            },
                        },
                    };
                    host.documents.fireDidSaveDocument(Uri.file(path.join(repo.path, '.jj', 'repo', 'op_heads', 'h')));
                    host.documents.fireDidSaveDocument(Uri.file(path.join(symlinkParent, 'outside.txt')));
                    await vi.waitFor(() => {
                        expect(realpathCalls.length).toBeGreaterThanOrEqual(2);
                    });
                    await Promise.allSettled(realpathCalls);
                    expect(triggerRefreshSpy).not.toHaveBeenCalled();
                } finally {
                    await changeManager?.dispose();
                    changeManager = undefined;
                    await symJj?.dispose();
                    await fs.rm(symlinkParent, { recursive: true, force: true });
                }
            },
        );

        it('preserves skipIfOpUnchanged when all deferred callers allow it, and clears it when any requires unconditional refresh', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            await changeManager.awaitWatchersReady();
            triggerRefreshSpy.mockClear();

            const scheduleDeferred = accessPrivate<(force?: boolean, skipIfOpUnchanged?: boolean) => void>(
                changeManager,
                '_scheduleDeferredRefresh',
            );

            // 1. Both op_heads (false, true) and working_copy (true, true) allow skipping if ops unchanged
            setPrivate(changeManager, 'lastExternalOpTime', Date.now());
            scheduleDeferred.call(changeManager, false, true);
            scheduleDeferred.call(changeManager, true, true);

            await vi.advanceTimersByTimeAsync(500);
            expect(triggerRefreshSpy).toHaveBeenCalledWith({
                forceSnapshot: true,
                reason: 'deferred watcher event',
                skipIfOpUnchanged: true,
            });

            // 2. Subsequent batch resets _pendingSkipIfOpUnchanged, then combining (false, true) with (true, false) clears it
            triggerRefreshSpy.mockClear();
            setPrivate(changeManager, 'lastExternalOpTime', Date.now());
            scheduleDeferred.call(changeManager, false, true);
            scheduleDeferred.call(changeManager, true, false);

            await vi.advanceTimersByTimeAsync(500);
            expect(triggerRefreshSpy).toHaveBeenCalledWith({
                forceSnapshot: true,
                reason: 'deferred watcher event',
            });
        });
    });

    describe('Native Watcher Integration (Real Timers)', () => {
        beforeEach(() => {
            vi.useRealTimers();
        });

        it('triggers refresh with forceSnapshot: true when working copy watcher reconnects without active writes', async () => {
            host.config.set('fileWatcherMode', 'watch');
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            await waitForLog('Working Copy Watcher] Started');
            triggerRefreshSpy.mockClear();

            const wcWatcher = accessPrivate<DirectoryWatcher | undefined>(changeManager, '_workingCopyWatcher');
            expect(wcWatcher).toBeDefined();
            if (!wcWatcher) {
                throw new Error('Working copy watcher undefined');
            }
            const onReconnect = accessPrivate<(() => void) | undefined>(wcWatcher, 'onReconnect');
            expect(onReconnect).toBeDefined();

            onReconnect?.();

            await vi.waitFor(() => {
                expect(triggerRefreshSpy).toHaveBeenCalledWith({
                    forceSnapshot: true,
                    reason: 'file watcher reconnected',
                });
            });
        });

        it('triggers refresh with forceSnapshot: false when op_heads watcher reconnects without active writes', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            await waitForLog('OpHeads Watcher] Started');
            triggerRefreshSpy.mockClear();

            const opHeadsWatcher = accessPrivate<DirectoryWatcher | undefined>(changeManager, '_opHeadsWatcher');
            expect(opHeadsWatcher).toBeDefined();
            if (!opHeadsWatcher) {
                throw new Error('OpHeads watcher undefined');
            }
            const onReconnect = accessPrivate<(() => void) | undefined>(opHeadsWatcher, 'onReconnect');
            expect(onReconnect).toBeDefined();

            onReconnect?.();

            await vi.waitFor(() => {
                expect(triggerRefreshSpy).toHaveBeenCalledWith({
                    forceSnapshot: false,
                    reason: 'op_heads watcher reconnected',
                });
            });
        });

        it('defers refresh when working copy watcher reconnects during active writes', async () => {
            host.config.set('fileWatcherMode', 'watch');
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            await waitForLog('Working Copy Watcher] Started');
            triggerRefreshSpy.mockClear();

            // Simulate recent write operation
            setPrivate(changeManager, 'lastExternalOpTime', Date.now());

            const wcWatcher = accessPrivate<DirectoryWatcher | undefined>(changeManager, '_workingCopyWatcher');
            if (!wcWatcher) {
                throw new Error('Working copy watcher undefined');
            }
            const onReconnect = accessPrivate<(() => void) | undefined>(wcWatcher, 'onReconnect');

            onReconnect?.();

            // Should not trigger immediately
            expect(triggerRefreshSpy).not.toHaveBeenCalled();

            // Wait for deferred refresh to execute after 500ms
            await vi.waitFor(
                () => {
                    expect(triggerRefreshSpy).toHaveBeenCalledWith({
                        forceSnapshot: true,
                        reason: 'deferred watcher event',
                    });
                },
                { timeout: 2000, interval: 50 },
            );
        });

        it('falls back to polling mode when working copy watcher reports permanent failure', async () => {
            host.config.set('fileWatcherMode', 'watch');
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            await waitForLog('Working Copy Watcher] Started');

            const wcWatcher = accessPrivate<DirectoryWatcher | undefined>(changeManager, '_workingCopyWatcher');
            if (!wcWatcher) {
                throw new Error('Working copy watcher undefined');
            }
            const onPermanentFailure = accessPrivate<((err: unknown) => void) | undefined>(
                wcWatcher,
                'onPermanentFailure',
            );
            expect(onPermanentFailure).toBeDefined();

            onPermanentFailure?.(new Error('inotify watch limit reached'));

            await waitForLog('Falling back to polling mode');
            expect(accessPrivate<string>(changeManager, '_fileWatcherMode')).toBe('polling');
            expect(accessPrivate<DirectoryWatcher | undefined>(changeManager, '_workingCopyWatcher')).toBeUndefined();
            const poller = accessPrivate<Poller>(changeManager, '_poller');
            expect(accessPrivate<boolean>(poller, '_isPolling')).toBe(true);
        });

        it('falls back to polling mode without showing inotify warning toast when directory limit or timeout is exceeded', async () => {
            let watchAttempts = 0;
            vi.spyOn(host.system.watcher, 'watch').mockImplementation(async (dirPath: string) => {
                if (dirPath === repo.path) {
                    watchAttempts++;
                    throw new Error('watcher: directory limit or timeout exceeded');
                }
                return { unsubscribe: async () => {} };
            });
            const warnSpy = vi.spyOn(host.ui, 'showWarning');

            host.config.set('fileWatcherMode', 'watch');
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            await waitForLog('Falling back to polling mode');
            expect(watchAttempts).toBe(1);
            expect(accessPrivate<string>(changeManager, '_fileWatcherMode')).toBe('polling');
            expect(accessPrivate<DirectoryWatcher | undefined>(changeManager, '_workingCopyWatcher')).toBeUndefined();
            expect(warnSpy).not.toHaveBeenCalled();
        });

        it('cleans up op_heads watcher when reporting permanent failure', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            await waitForLog('OpHeads Watcher] Started');

            const opHeadsWatcher = accessPrivate<DirectoryWatcher | undefined>(changeManager, '_opHeadsWatcher');
            if (!opHeadsWatcher) {
                throw new Error('OpHeads watcher undefined');
            }
            const onPermanentFailure = accessPrivate<((err: unknown) => void) | undefined>(
                opHeadsWatcher,
                'onPermanentFailure',
            );
            expect(onPermanentFailure).toBeDefined();

            onPermanentFailure?.(new Error('inotify watch limit reached'));

            await waitForLog('OpHeads watcher permanently failed');
            expect(accessPrivate<DirectoryWatcher | undefined>(changeManager, '_opHeadsWatcher')).toBeUndefined();
        });

        it('switches to watch mode when configured and detects changes', async () => {
            // Setup config to return 'watch'
            host.config.set('fileWatcherMode', 'watch');

            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // Wait for watchers to start
            await waitForLog('Working Copy Watcher] Started');
            // Give it a bit more time to settle
            await new Promise((resolve) => setTimeout(resolve, 800));

            // Create a file to trigger the watcher
            const testFile = path.join(repo.path, 'test_watch.txt');
            await fs.writeFile(testFile, 'hello');

            // Wait for event to propagate
            await vi.waitFor(
                () => {
                    const found = triggerRefreshSpy.mock.calls.some((call) => call[0].reason === 'file watcher event');
                    expect(found, 'Trigger refresh for file watcher event was not called').toBe(true);
                },
                { timeout: 10000, interval: 100 },
            );
        });

        it('switches mode dynamically when onDidChangeConfiguration fires at runtime', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // Initially polling mode
            await changeManager.awaitWatchersReady();

            // Change setting at runtime
            host.config.set('fileWatcherMode', 'watch');

            // Wait for watcher to start dynamically
            await waitForLog('Working Copy Watcher] Started');
            await new Promise((resolve) => setTimeout(resolve, 800));

            const testFile = path.join(repo.path, 'dynamic_watch.txt');
            await fs.writeFile(testFile, 'dynamic');

            await vi.waitFor(
                () => {
                    const found = triggerRefreshSpy.mock.calls.some((call) => call[0].reason === 'file watcher event');
                    expect(found, 'Trigger refresh for dynamic file watcher event was not called').toBe(true);
                },
                { timeout: 10000, interval: 100 },
            );
        });

        it('falls back to polling mode if working copy watcher fails to start', async () => {
            const watcherStartSpy = vi.spyOn(DirectoryWatcher.prototype, 'start').mockImplementation(async function (
                this: DirectoryWatcher,
            ) {
                const name = accessPrivate<string>(this, 'name');
                if (name === 'Working Copy Watcher') {
                    throw new Error('Watch backend startup failure simulation');
                }
            });

            try {
                host.config.set('fileWatcherMode', 'watch');
                changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

                await waitForLog('Falling back to polling mode');
                expect(outputChannel.info).toHaveBeenCalledWith(
                    expect.stringContaining('Falling back to polling mode'),
                );
            } finally {
                watcherStartSpy.mockRestore();
            }
        });

        it('handles op_heads changes with real watcher', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // Wait for op_heads watcher to start
            await waitForLog('OpHeads Watcher] Started');

            // Trigger an op_heads change using a separate TestRepo instance
            // (Simulates an external jj operation)
            const triggeringRepo = new TestRepo(repo.path);
            triggeringRepo.new([], 'trigger refresh');

            // Wait for event
            await vi.waitFor(
                () => {
                    const found = triggerRefreshSpy.mock.calls.some((call) => call[0].reason === 'jj operation');
                    expect(found, 'Trigger refresh for jj operation was not called').toBe(true);
                },
                { timeout: 10000, interval: 100 },
            );
        });

        it('handles op_heads changes in non-default workspace', async () => {
            const secondRepo = repo.workspaceAdd('second_workspace');
            const secondJj = new JjService(secondRepo.path, {
                info: () => {},
                warn: () => {},
                error: () => {},
                debug: () => {},
            });

            changeManager = new ChangeDetectionManager(
                secondRepo.path,
                secondJj,
                outputChannel,
                triggerRefreshSpy,
                host,
            );

            // Wait for op_heads watcher to start
            await waitForLog('OpHeads Watcher] Started');

            // Trigger an op_heads change in the second workspace using the secondary TestRepo instance
            // (Acts as an external operation from the perspective of the ChangeDetectionManager's JjService)
            secondRepo.new([], 'trigger refresh');

            // Wait for event
            await vi.waitFor(
                () => {
                    const found = triggerRefreshSpy.mock.calls.some((call) => call[0].reason === 'jj operation');
                    expect(found, 'Trigger refresh for jj operation was not called in second workspace').toBe(true);
                },
                { timeout: 10000, interval: 100 },
            );
        });

        it('filters out negated patterns from .gitignore', async () => {
            // Setup config to return 'watch'
            host.config.set('fileWatcherMode', 'watch');

            // Create .gitignore with negated pattern and a directory to ignore
            await fs.writeFile(path.join(repo.path, '.gitignore'), 'ignore_me\n!keep_me\n#comment');
            await fs.mkdir(path.join(repo.path, 'ignore_me'), { recursive: true });

            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // Wait for watcher to start, then settle to flush any
            // FSEvents catch-up events from the mkdir before the watcher started.
            await waitForLog('Working Copy Watcher] Started');
            await new Promise((resolve) => setTimeout(resolve, 500));
            triggerRefreshSpy.mockClear();

            // Write to the ignored directory — should NOT trigger
            await fs.writeFile(path.join(repo.path, 'ignore_me', 'secret.txt'), 'hidden');

            // Wait to confirm no event fires for ignored file
            await new Promise((resolve) => setTimeout(resolve, 500));
            const ignoredCalls = triggerRefreshSpy.mock.calls.filter((call) => call[0].reason === 'file watcher event');
            expect(ignoredCalls, 'Ignored file should not have triggered a refresh').toHaveLength(0);

            // Write to a non-ignored path — SHOULD trigger
            await fs.writeFile(path.join(repo.path, 'visible.txt'), 'visible');

            await vi.waitFor(
                () => {
                    const found = triggerRefreshSpy.mock.calls.some((call) => call[0].reason === 'file watcher event');
                    expect(found, 'Expected file watcher event for visible.txt').toBe(true);
                },
                { timeout: 10000, interval: 100 },
            );
        });

        it('ignores directories matching literal patterns like /out/', async () => {
            // Setup config to return 'watch'
            host.config.set('fileWatcherMode', 'watch');

            repo.writeFile('.gitignore', '/out*/');

            const ignoredDir = path.join(repo.path, 'out');
            await fs.mkdir(ignoredDir, { recursive: true });

            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // Wait for both watchers to start and settle. We wait for the op_heads watcher too
            // because it sets lastExternalOpTime, which makes hasActiveOrRecentWrites true for 500ms.
            await waitForLog('Working Copy Watcher] Started');
            await waitForLog('OpHeads Watcher] Started');
            await new Promise((resolve) => setTimeout(resolve, 800));
            triggerRefreshSpy.mockClear();

            // 1. Write to the ignored directory — should NOT trigger
            await fs.writeFile(path.join(ignoredDir, 'build.log'), 'building...');

            // Wait to confirm no event fires for ignored file
            await new Promise((resolve) => setTimeout(resolve, 800));
            const ignoredCalls = triggerRefreshSpy.mock.calls.filter((call) => call[0].reason === 'file watcher event');
            expect(ignoredCalls, 'File in /out/ directory should not have triggered a refresh').toHaveLength(0);

            // 2. Write to a non-ignored path — SHOULD trigger.
            // IMPORTANT: Use fs.writeFile directly (not repo.writeFile) to avoid triggering
            // `jj status` (snapshot), which writes to op_heads and sets lastExternalOpTime,
            // causing hasActiveOrRecentWrites to suppress the working copy watcher callback.
            await fs.writeFile(path.join(repo.path, 'readme.md'), 'hello');

            await vi.waitFor(
                () => {
                    const found = triggerRefreshSpy.mock.calls.some((call) => call[0].reason === 'file watcher event');
                    expect(found, 'Expected file watcher event for readme.md').toBe(true);
                },
                { timeout: 10000, interval: 100 },
            );
        });

        it('ignores secondary workspace directories', async () => {
            // Setup config to return 'watch'
            host.config.set('fileWatcherMode', 'watch');

            // Create a secondary workspace directory inside the main repo
            const secondRepo = repo.workspaceAdd('second_workspace');

            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);

            // Wait for watchers to start and settle
            await waitForLog('Working Copy Watcher] Started');
            await new Promise((resolve) => setTimeout(resolve, 800));
            triggerRefreshSpy.mockClear();

            // Write to the secondary workspace directory - should NOT trigger
            const secondWorkspaceFile = path.join(secondRepo.path, 'somefile.txt');
            await fs.writeFile(secondWorkspaceFile, 'change');

            // Wait to confirm no event fires for secondary workspace file
            await new Promise((resolve) => setTimeout(resolve, 800));
            const ignoredCalls = triggerRefreshSpy.mock.calls.filter((call) => call[0].reason === 'file watcher event');
            expect(ignoredCalls, 'File in secondary workspace should not have triggered a refresh').toHaveLength(0);

            // Write to a main workspace path - SHOULD trigger
            await fs.writeFile(path.join(repo.path, 'visible.txt'), 'visible');

            await vi.waitFor(
                () => {
                    const found = triggerRefreshSpy.mock.calls.some((call) => call[0].reason === 'file watcher event');
                    expect(found, 'Expected file watcher event for visible.txt').toBe(true);
                },
                { timeout: 10000, interval: 100 },
            );
        });

        it('latches forceSnapshot across multiple deferred refresh schedules', async () => {
            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            await changeManager.awaitWatchersReady();
            triggerRefreshSpy.mockClear();

            // Simulate active writes
            setPrivate(changeManager, 'lastExternalOpTime', Date.now());

            const scheduleDeferred = accessPrivate<(force?: boolean) => void>(
                changeManager,
                '_scheduleDeferredRefresh',
            );
            // First schedule with forceSnapshot = true
            scheduleDeferred.call(changeManager, true);
            // Second schedule during same timer with forceSnapshot = false (e.g. from op_heads)
            scheduleDeferred.call(changeManager, false);

            await vi.waitFor(
                () => {
                    expect(triggerRefreshSpy).toHaveBeenCalledWith({
                        forceSnapshot: true,
                        reason: 'deferred watcher event',
                    });
                },
                { timeout: 2000, interval: 50 },
            );
        });

        it('falls back to watching .jj/working_copy/checkout when op_heads/heads does not exist (custom jj backend)', async () => {
            await fs.rm(path.join(repo.path, '.jj', 'repo', 'op_heads', 'heads'), { recursive: true, force: true });

            const heads1 = await jj.getOperationHeads();
            expect(heads1).toHaveLength(1);
            expect(heads1[0]).toMatch(/^[0-9a-f]+$/);

            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            await waitForLog('OpHeads Watcher] Started');
            await new Promise((resolve) => setTimeout(resolve, 400));
            triggerRefreshSpy.mockClear();

            const checkoutPath = path.join(repo.path, '.jj', 'working_copy', 'checkout');
            await fs.writeFile(checkoutPath, Buffer.from('new-custom-op-head-state'));

            await vi.waitFor(
                () => {
                    const found = triggerRefreshSpy.mock.calls.some((call) => call[0].reason === 'jj operation');
                    expect(found, 'Expected jj operation refresh when checkout file changed').toBe(true);
                },
                { timeout: 5000, interval: 100 },
            );
        });

        it('watches .citc/modified when present in watch mode instead of full workspace root', async () => {
            const citcModifiedDir = path.join(repo.path, '.citc', 'modified');
            await fs.mkdir(citcModifiedDir, { recursive: true });
            host.config.set('fileWatcherMode', 'watch');

            changeManager = new ChangeDetectionManager(repo.path, jj, outputChannel, triggerRefreshSpy, host);
            await waitForLog('Working Copy Watcher] Started');

            const wcWatcher = accessPrivate<DirectoryWatcher | undefined>(changeManager, '_workingCopyWatcher');
            expect(wcWatcher).toBeDefined();
            if (!wcWatcher) {
                throw new Error('Working copy watcher undefined');
            }
            expect(accessPrivate<string>(wcWatcher, 'path')).toBeSameFsPath(citcModifiedDir);
        });
    });
});
