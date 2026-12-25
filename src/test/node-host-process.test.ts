/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import { ProcessTimeoutError } from '../core/host/host-system';
import { NodeHostFs, NodeHostProcess } from '../core/host/node-host-system';
import { isNodeErrorWithCode } from '../utils/error-utils';
import { ScopedTempDir } from './scoped-helpers';

function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return !isNodeErrorWithCode(err, 'ESRCH');
    }
}

function killPidBestEffort(pid: number): void {
    try {
        process.kill(-pid, 'SIGKILL');
    } catch {}
    try {
        process.kill(pid, 'SIGKILL');
    } catch {}
}

describe('NodeHostProcess timeout & process-group termination', () => {
    test.skipIf(process.platform === 'win32')(
        'escalates SIGTERM to SIGKILL and terminates grandchild process group before rejecting',
        async () => {
            using tempDir = new ScopedTempDir(path.join(os.tmpdir(), 'jj-node-proc-test-'));
            const pidFile = path.join(tempDir.path, 'grandchild.pid');
            const proc = new NodeHostProcess(new NodeHostFs(tempDir.path), 250);
            let grandchildPid = 0;

            try {
                const start = Date.now();
                let caught: unknown;
                try {
                    await proc.execFile(
                        '/bin/sh',
                        ['-c', 'trap \'\' TERM; sleep 30 & printf \'%s\' "$!" > "$1"; wait', 'sh', pidFile],
                        { timeout: 400 },
                    );
                } catch (err) {
                    caught = err;
                }
                const elapsed = Date.now() - start;

                expect(caught).toBeInstanceOf(ProcessTimeoutError);
                expect(elapsed).toBeGreaterThanOrEqual(550);
                expect(elapsed).toBeLessThan(5_000);

                grandchildPid = Number.parseInt((await fs.readFile(pidFile, 'utf8')).trim(), 10);
                expect(Number.isFinite(grandchildPid) && grandchildPid > 0).toBe(true);

                await expect.poll(() => isPidAlive(grandchildPid), { timeout: 1_500 }).toBe(false);
            } finally {
                if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
                    killPidBestEffort(grandchildPid);
                }
            }
        },
    );

    test.skipIf(process.platform === 'win32')(
        'escalates to SIGKILL when leader exits on SIGTERM while grandchild traps SIGTERM holding stdout',
        async () => {
            using tempDir = new ScopedTempDir(path.join(os.tmpdir(), 'jj-node-proc-orphan-'));
            const pidFile = path.join(tempDir.path, 'grandchild.pid');
            const proc = new NodeHostProcess(new NodeHostFs(tempDir.path), 250);
            let grandchildPid = 0;

            try {
                let caught: unknown;
                try {
                    await proc.execFile(
                        '/bin/sh',
                        ['-c', 'sh -c "trap \'\' TERM; sleep 30" & printf \'%s\' "$!" > "$1"; sleep 30', 'sh', pidFile],
                        { timeout: 300 },
                    );
                } catch (err) {
                    caught = err;
                }

                expect(caught).toBeInstanceOf(ProcessTimeoutError);
                grandchildPid = Number.parseInt((await fs.readFile(pidFile, 'utf8')).trim(), 10);
                expect(Number.isFinite(grandchildPid) && grandchildPid > 0).toBe(true);

                await expect.poll(() => isPidAlive(grandchildPid), { timeout: 1_500 }).toBe(false);
            } finally {
                if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
                    killPidBestEffort(grandchildPid);
                }
            }
        },
    );

    test.skipIf(process.platform === 'win32')('aborts process group and cleans up scratch dir on timeout', async () => {
        using tempDir = new ScopedTempDir(path.join(os.tmpdir(), 'jj-node-proc-abort-'));
        const proc = new NodeHostProcess(new NodeHostFs(tempDir.path), 200);

        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), 150);
        try {
            await expect(proc.execFile('/bin/sh', ['-c', 'sleep 30'], { signal: controller.signal })).rejects.toThrow(
                'Request aborted',
            );
        } finally {
            clearTimeout(abortTimer);
        }

        await expect(
            proc.execFileInScratchDir({
                file: '/bin/sh',
                args: ['-c', 'sleep 30'],
                scratchPrefix: 'jj-scratch-timeout-',
                subdirs: ['left', 'right'],
                options: { timeout: 150 },
            }),
        ).rejects.toThrow(ProcessTimeoutError);

        const entries = await fs.readdir(tempDir.path);
        expect(entries.filter((e) => e.startsWith('jj-scratch-timeout-'))).toEqual([]);
    });
});
