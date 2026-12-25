/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import * as cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { JjService } from '../core/jj-service';
import { createMock } from './test-utils';

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    return {
        ...actual,
        spawn: vi.fn(),
    };
});

interface FakeChildHandle {
    readonly child: cp.ChildProcess;
    readonly killSpy: ReturnType<typeof vi.fn>;
    readonly stdout: PassThrough;
    readonly stderr: PassThrough;
    emitSuccess(stdoutText: string): void;
    emitClose(code: number | null, signal: NodeJS.Signals | null): void;
}

function createFakeChild(options?: { autoCloseOnKill?: boolean; pid?: number }): FakeChildHandle {
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let exitCode: number | null = null;
    let signalCode: NodeJS.Signals | null = null;
    let killed = false;

    const emitClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        exitCode = code;
        signalCode = signal;
        stdout.end();
        stderr.end();
        emitter.emit('exit', code, signal);
        emitter.emit('close', code, signal);
    };

    const killSpy = vi.fn((signal?: NodeJS.Signals | number) => {
        killed = true;
        if (options?.autoCloseOnKill !== false) {
            emitClose(null, typeof signal === 'string' ? signal : 'SIGTERM');
        }
        return true;
    });

    const child = createMock<cp.ChildProcess>({
        pid: options?.pid,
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

    return {
        child,
        killSpy,
        stdout,
        stderr,
        emitSuccess(stdoutText: string) {
            stdout.write(stdoutText);
            emitClose(0, null);
        },
        emitClose,
    };
}

describe('JjService Write Operation Timeout', () => {
    let jjService: JjService;
    let logs: string[] = [];

    beforeEach(() => {
        vi.useFakeTimers();
        logs = [];
        jjService = new JjService('/fake/path', {
            info: (msg) => logs.push(msg),
            warn: (msg) => logs.push(msg),
            error: (msg) => logs.push(msg),
            debug: (msg) => logs.push(msg),
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    test('hasActiveWriteOps reflects pending mutation operations', async () => {
        let handle!: FakeChildHandle;
        vi.mocked(cp.spawn).mockImplementation(() => {
            handle = createFakeChild();
            return handle.child;
        });

        expect(jjService.hasActiveWriteOps).toBe(false);

        const abandonPromise = jjService.abandon('test-rev');

        expect(jjService.hasActiveWriteOps).toBe(true);
        expect(jjService.writeOpCount).toBe(1);

        // Wait a microtask for _mutationMutex to invoke cp.spawn
        await Promise.resolve();

        handle.emitSuccess('done');
        await abandonPromise;

        expect(jjService.hasActiveWriteOps).toBe(false);
        expect(jjService.writeOpCount).toBe(0);
    });

    test('mutation timeout kills child and keeps mutation lock until child exits', async () => {
        const handle = createFakeChild({ autoCloseOnKill: false });
        vi.mocked(cp.spawn).mockImplementation(() => handle.child);

        expect(jjService.hasActiveWriteOps).toBe(false);

        const abandonPromise = jjService.abandon('test-rev');

        expect(jjService.hasActiveWriteOps).toBe(true);
        expect(jjService.writeOpCount).toBe(1);

        let rejectionError: Error | undefined;
        abandonPromise.catch((e: Error) => {
            rejectionError = e;
        });

        await vi.advanceTimersByTimeAsync(59_000);
        expect(jjService.hasActiveWriteOps).toBe(true);
        expect(handle.killSpy).not.toHaveBeenCalled();

        // Timeout triggers termination, but child has not exited yet — lock MUST stay held.
        await vi.advanceTimersByTimeAsync(1_500);
        if (process.platform === 'win32') {
            expect(handle.killSpy).toHaveBeenCalledWith();
        } else {
            expect(handle.killSpy).toHaveBeenCalledWith('SIGTERM');
        }
        expect(rejectionError).toBeUndefined();
        expect(jjService.hasActiveWriteOps).toBe(true);
        expect(jjService.writeOpCount).toBe(1);

        // On POSIX, escalates to SIGKILL after 2s grace period if still running.
        await vi.advanceTimersByTimeAsync(1_500);
        if (process.platform !== 'win32') {
            expect(handle.killSpy).toHaveBeenCalledWith('SIGKILL');
        }
        expect(rejectionError).toBeUndefined();
        expect(jjService.hasActiveWriteOps).toBe(true);

        const clearCacheSpy = vi.spyOn(jjService, 'clearCache');
        // Only once the child closes does the promise reject, clear caches, and release the mutation lock.
        handle.emitClose(null, 'SIGKILL');
        await expect(abandonPromise).rejects.toThrow('Mutation operation timed out after 60s');

        expect(clearCacheSpy).toHaveBeenCalledTimes(1);
        expect(jjService.hasActiveWriteOps).toBe(false);
        expect(jjService.writeOpCount).toBe(0);
    });

    test('completed operation clears timeout without double-decrementing', async () => {
        let handle!: FakeChildHandle;
        vi.mocked(cp.spawn).mockImplementation(() => {
            handle = createFakeChild();
            return handle.child;
        });

        const abandonPromise = jjService.abandon('test-rev');
        expect(jjService.writeOpCount).toBe(1);

        await Promise.resolve();

        handle.emitSuccess('done');
        await abandonPromise;

        expect(jjService.writeOpCount).toBe(0);

        await vi.advanceTimersByTimeAsync(70_000);

        expect(jjService.writeOpCount).toBe(0);
    });

    test('read operation times out after 120 seconds and kills child', async () => {
        const handle = createFakeChild({ autoCloseOnKill: true });
        vi.mocked(cp.spawn).mockImplementation(() => handle.child);

        const logPromise = jjService.getLog();
        let rejectionError: Error | undefined;
        logPromise.catch((e: Error) => {
            rejectionError = e;
        });

        await vi.advanceTimersByTimeAsync(121_000);

        expect(rejectionError?.message).toContain('Read operation timed out after 120s');
        if (process.platform === 'win32') {
            expect(handle.killSpy).toHaveBeenCalledWith();
        } else {
            expect(handle.killSpy).toHaveBeenCalledWith('SIGTERM');
        }
    });
});
