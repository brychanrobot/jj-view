/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { REMOTE_KILL_HEADROOM_MS } from '../core/host/host-system';
import { JjService, NO_OP_LOGGER } from '../core/jj-service';
import { createMock } from './test-utils';

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    return {
        ...actual,
        spawn: vi.fn(),
    };
});

function createFakeChild(options?: { autoComplete?: string }): cp.ChildProcess {
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let exitCode: number | null = null;
    let signalCode: NodeJS.Signals | null = null;
    let killed = false;

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        exitCode = code;
        signalCode = signal;
        stdout.end();
        stderr.end();
        emitter.emit('exit', code, signal);
        emitter.emit('close', code, signal);
    };

    const killSpy = vi.fn((signal?: NodeJS.Signals | number) => {
        killed = true;
        finish(null, typeof signal === 'string' ? signal : 'SIGTERM');
        return true;
    });

    const child = createMock<cp.ChildProcess>({
        stdout,
        stderr,
        stdin: null,
    });
    Object.defineProperties(child, {
        exitCode: {
            get: () => exitCode,
            configurable: true,
        },
        signalCode: {
            get: () => signalCode,
            configurable: true,
        },
        killed: {
            get: () => killed,
            configurable: true,
        },
    });
    Reflect.set(child, 'kill', killSpy);
    Reflect.set(child, 'on', emitter.on.bind(emitter));
    Reflect.set(child, 'once', emitter.once.bind(emitter));
    Reflect.set(child, 'off', emitter.off.bind(emitter));
    Reflect.set(child, 'removeListener', emitter.removeListener.bind(emitter));
    Reflect.set(child, 'emit', emitter.emit.bind(emitter));

    if (options?.autoComplete !== undefined) {
        queueMicrotask(() => {
            stdout.write(options.autoComplete);
            finish(0, null);
        });
    }

    return child;
}

describe('JjService Timeout Tests', () => {
    let jjService: JjService;

    beforeEach(() => {
        jjService = new JjService('/mock/root', NO_OP_LOGGER);
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.clearAllMocks();
        vi.useRealTimers();
    });

    test('upload command uses 6 minute timeout', async () => {
        vi.mocked(cp.spawn).mockImplementation(() => createFakeChild());

        const uploadPromise = jjService.upload('@', 'git', 'push');

        await vi.advanceTimersByTimeAsync(2 * 60 * 1000);

        let rejected = false;
        uploadPromise.catch(() => {
            rejected = true;
        });

        await new Promise((resolve) => process.nextTick(resolve));
        expect(rejected).toBe(false);

        await vi.advanceTimersByTimeAsync(4 * 60 * 1000 + 100);

        await expect(uploadPromise).rejects.toThrow('Mutation operation timed out after 360s');
    });

    test('sync command uses 6 minute timeout', async () => {
        vi.mocked(cp.spawn).mockImplementation(() => createFakeChild());

        const syncPromise = jjService.sync('sync', '-a');
        await Promise.resolve();

        await vi.advanceTimersByTimeAsync(2 * 60 * 1000);

        let rejected = false;
        syncPromise.catch(() => {
            rejected = true;
        });

        await new Promise((resolve) => process.nextTick(resolve));
        expect(rejected).toBe(false);

        await vi.advanceTimersByTimeAsync(4 * 60 * 1000 + 100);

        await expect(syncPromise).rejects.toThrow('Mutation operation timed out after 360s');
    });

    test('other mutations use 1 minute timeout', async () => {
        vi.mocked(cp.spawn).mockImplementation(() => createFakeChild());

        const newPromise = jjService.new({ message: 'test' });

        await vi.advanceTimersByTimeAsync(30_000);

        let rejected = false;
        newPromise.catch(() => {
            rejected = true;
        });
        await new Promise((resolve) => process.nextTick(resolve));
        expect(rejected).toBe(false);

        await vi.advanceTimersByTimeAsync(31_000);

        await expect(newPromise).rejects.toThrow('Mutation operation timed out after 60s');
    });

    test('read operations use 2 minute timeout', async () => {
        vi.mocked(cp.spawn).mockImplementation(() => createFakeChild());

        const readPromise = jjService.getRepoRoot();

        await vi.advanceTimersByTimeAsync(60_000);

        let rejected = false;
        readPromise.catch(() => {
            rejected = true;
        });
        await new Promise((resolve) => process.nextTick(resolve));
        expect(rejected).toBe(false);

        await vi.advanceTimersByTimeAsync(61_000);

        await expect(readPromise).rejects.toThrow('Read operation timed out after 120s');
    });

    test('clears timeout timer on read operation completion', async () => {
        const warnSpy = vi.fn();
        const logger = { ...NO_OP_LOGGER, warn: warnSpy };
        const service = new JjService('/mock/root', logger);

        vi.mocked(cp.spawn).mockImplementation(() => createFakeChild({ autoComplete: '/mock/root' }));

        const result = await service.getRepoRoot();
        expect(result).toBe('/mock/root');

        await vi.advanceTimersByTimeAsync(3 * 60 * 1000);

        expect(warnSpy).not.toHaveBeenCalled();
    });

    test('reads timeout duration from getConfig callback', async () => {
        vi.mocked(cp.spawn).mockImplementation(() => createFakeChild());

        const getConfig = vi.fn().mockImplementation((key: string, defaultValue?: unknown) => {
            if (key === 'readTimeoutSeconds') {
                return 15;
            }
            return defaultValue;
        });

        const service = new JjService('/mock/root', NO_OP_LOGGER, { getConfig });
        const readPromise = service.getRepoRoot();

        await vi.advanceTimersByTimeAsync(10_000);

        let rejected = false;
        readPromise.catch(() => {
            rejected = true;
        });
        await new Promise((resolve) => process.nextTick(resolve));
        expect(rejected).toBe(false);

        await vi.advanceTimersByTimeAsync(6000);

        await expect(readPromise).rejects.toThrow('Read operation timed out after 15s');
        expect(getConfig).toHaveBeenCalledWith('readTimeoutSeconds', 120);
    });

    test('reads mutationTimeoutSeconds from getConfig and falls back to 60s on invalid values', async () => {
        vi.mocked(cp.spawn).mockImplementation(() => createFakeChild());

        let configuredMutationTimeout: number = 95;
        let configuredReadTimeout: number = Number.POSITIVE_INFINITY;
        const getConfig = vi.fn().mockImplementation((key: string, defaultValue?: unknown) => {
            if (key === 'mutationTimeoutSeconds') {
                return configuredMutationTimeout;
            }
            if (key === 'readTimeoutSeconds') {
                return configuredReadTimeout;
            }
            return defaultValue;
        });

        const service = new JjService('/mock/root', NO_OP_LOGGER, { getConfig });
        const customMutPromise = service.abandon('rev');
        customMutPromise.catch(() => {});
        await vi.advanceTimersByTimeAsync(65_000);
        // Still running past default 60s when configured to 95s.
        await vi.advanceTimersByTimeAsync(31_000);
        await expect(customMutPromise).rejects.toThrow('Mutation operation timed out after 95s');

        for (const invalid of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
            configuredMutationTimeout = invalid;
            const fallbackPromise = service.abandon('rev');
            fallbackPromise.catch(() => {});
            await vi.advanceTimersByTimeAsync(61_000);
            await expect(fallbackPromise).rejects.toThrow('Mutation operation timed out after 60s');
        }

        for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY]) {
            configuredReadTimeout = invalid;
            const readFallbackPromise = service.getRepoRoot();
            readFallbackPromise.catch(() => {});
            await vi.advanceTimersByTimeAsync(121_000);
            await expect(readFallbackPromise).rejects.toThrow('Read operation timed out after 120s');
        }
    });

    test('fallback watchdog fires after REMOTE_KILL_HEADROOM_MS + 5s when host ignores options.timeout', async () => {
        let killCalled = false;
        const service = new JjService('/mock/root', NO_OP_LOGGER, {
            system: {
                platform: 'linux',
                fs: createMock(),
                watcher: createMock(),
                process: {
                    execFile: (_file, _args, opts) => {
                        opts?.onSpawn?.({
                            kill: () => {
                                killCalled = true;
                                return true;
                            },
                        });
                        return new Promise(() => {});
                    },
                    execFileInScratchDir: async () => {
                        throw new Error('unused');
                    },
                    getHelperCommand: async () => ({ executable: '', args: [] }),
                },
            },
        });

        const abandonPromise = service.abandon('rev');
        let rejectionError: Error | undefined;
        abandonPromise.catch((e: Error) => {
            rejectionError = e;
        });

        // Must NOT fire at maxDuration (60s) or even maxDuration + REMOTE_KILL_HEADROOM_MS (70s).
        await vi.advanceTimersByTimeAsync(60_000 + REMOTE_KILL_HEADROOM_MS);
        expect(rejectionError).toBeUndefined();
        expect(killCalled).toBe(false);

        // Fires at maxDuration + REMOTE_KILL_HEADROOM_MS + 5_000 (75s).
        await vi.advanceTimersByTimeAsync(5_500);
        expect(killCalled).toBe(true);
        expect(rejectionError?.message).toContain('Mutation operation timed out after 60s');
    });
});
