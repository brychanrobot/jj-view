/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { NodeHostProcess } from '../core/host/node-host-system';

const execFileAsync = promisify(execFile);

function getExitCode(err: unknown): number | undefined {
    if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'number') {
        return err.code;
    }
    return undefined;
}

function getStderr(err: unknown): string {
    if (typeof err === 'object' && err !== null && 'stderr' in err && typeof err.stderr === 'string') {
        return err.stderr;
    }
    return '';
}

describe('Go Helper Binary', () => {
    let tmpDir: string;
    const hostProcess = new NodeHostProcess();

    beforeAll(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jj-helper-test-'));
    });

    afterAll(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    describe('conflict-capture', () => {
        test('copies base, left, and right files to output directory and writes .complete', async () => {
            const outDir = path.join(tmpDir, 'conflict-out');
            await fs.mkdir(outDir, { recursive: true });

            const baseFile = path.join(tmpDir, 'base.txt');
            const leftFile = path.join(tmpDir, 'left.txt');
            const rightFile = path.join(tmpDir, 'right.txt');

            await fs.writeFile(baseFile, 'base', 'utf8');
            await fs.writeFile(leftFile, 'left', 'utf8');
            await fs.writeFile(rightFile, 'right', 'utf8');

            const helper = await hostProcess.getHelperCommand('conflict-capture');

            let exitCode = 0;
            try {
                await execFileAsync(helper.executable, [...helper.args, baseFile, leftFile, rightFile, outDir]);
            } catch (err: unknown) {
                // Helper exits with code 1 so jj resolve aborts without auto-resolving
                exitCode = getExitCode(err) ?? -1;
            }
            expect(exitCode).toBe(1);

            expect(await fs.readFile(path.join(outDir, 'base'), 'utf8')).toBe('base');
            expect(await fs.readFile(path.join(outDir, 'left'), 'utf8')).toBe('left');
            expect(await fs.readFile(path.join(outDir, 'right'), 'utf8')).toBe('right');
            await expect(fs.access(path.join(outDir, '.complete'))).resolves.toBeUndefined();
        });
    });

    describe('batch-diff', () => {
        test('copies left and right directories and preserves binary data', async () => {
            const leftDir = path.join(tmpDir, 'batch-diff-l');
            const rightDir = path.join(tmpDir, 'batch-diff-r');

            await fs.mkdir(path.join(leftDir, 'folder'), { recursive: true });
            await fs.mkdir(path.join(rightDir, 'folder'), { recursive: true });

            const binaryData = Buffer.from([0x00, 0x1a, 0xff, 0x00, 0x42]);
            await fs.writeFile(path.join(leftDir, 'folder', 'l.bin'), binaryData);
            await fs.writeFile(path.join(rightDir, 'folder', 'r.txt'), 'r', 'utf8');

            const outLeftDir = path.join(tmpDir, 'batch-diff-out-l');
            const outRightDir = path.join(tmpDir, 'batch-diff-out-r');

            const helper = await hostProcess.getHelperCommand('batch-diff');

            let exitCode = 0;
            try {
                await execFileAsync(helper.executable, [...helper.args, leftDir, rightDir, outLeftDir, outRightDir]);
            } catch (err: unknown) {
                exitCode = getExitCode(err) ?? -1;
            }
            expect(exitCode).toBe(1);

            expect(await fs.readFile(path.join(outLeftDir, 'folder', 'l.bin'))).toEqual(binaryData);
            expect(await fs.readFile(path.join(outRightDir, 'folder', 'r.txt'), 'utf8')).toBe('r');
            await expect(fs.access(path.join(outRightDir, '.complete'))).resolves.toBeUndefined();
        });
    });

    describe('batch-edit', () => {
        test('copies multiple files via positional arguments', async () => {
            const leftDir = path.join(tmpDir, 'batch-edit-l');
            const rightDir = path.join(tmpDir, 'batch-edit-r');

            await fs.mkdir(leftDir, { recursive: true });
            await fs.mkdir(rightDir, { recursive: true });

            const src1 = path.join(tmpDir, 'src1.txt');
            const src2 = path.join(tmpDir, 'src2.txt');

            await fs.writeFile(src1, 'write1', 'utf8');
            await fs.writeFile(src2, 'write2', 'utf8');

            const helper = await hostProcess.getHelperCommand('batch-edit');
            const result = await execFileAsync(helper.executable, [
                ...helper.args,
                leftDir,
                rightDir,
                src1,
                path.join('nested', 'target1.txt'),
                src2,
                'target2.txt',
            ]);
            expect(result.stderr).toBe('');

            expect(await fs.readFile(path.join(rightDir, 'nested', 'target1.txt'), 'utf8')).toBe('write1');
            expect(await fs.readFile(path.join(rightDir, 'target2.txt'), 'utf8')).toBe('write2');
        });

        test('copies binary files and special-character paths via --manifest', async () => {
            const leftDir = path.join(tmpDir, 'batch-edit-manifest-l');
            const rightDir = path.join(tmpDir, 'batch-edit-manifest-r');

            await fs.mkdir(leftDir, { recursive: true });
            await fs.mkdir(rightDir, { recursive: true });

            const src = path.join(tmpDir, 'src.bin');
            const payload = Buffer.from([0x00, 0x05, 0x1a, 0xfe, 0xff, 0x00]);
            await fs.writeFile(src, payload);

            const destRel = 'spaces dir/a&b%c!d^e.bin';
            const manifestPath = path.join(tmpDir, 'manifest.json');
            await fs.writeFile(manifestPath, JSON.stringify({ files: [{ src, dest: destRel }] }), 'utf8');

            const helper = await hostProcess.getHelperCommand('batch-edit');
            await execFileAsync(helper.executable, [...helper.args, leftDir, rightDir, '--manifest', manifestPath]);

            expect(await fs.readFile(path.join(rightDir, destRel))).toEqual(payload);
        });

        test('rejects escaping destination paths', async () => {
            const leftDir = path.join(tmpDir, 'batch-edit-escape-l');
            const rightDir = path.join(tmpDir, 'batch-edit-escape-r');

            await fs.mkdir(leftDir, { recursive: true });
            await fs.mkdir(rightDir, { recursive: true });

            const src = path.join(tmpDir, 'escape-src.txt');
            await fs.writeFile(src, 'nope', 'utf8');

            const helper = await hostProcess.getHelperCommand('batch-edit');
            let rejected: unknown;
            try {
                await execFileAsync(helper.executable, [...helper.args, leftDir, rightDir, src, '../escape.txt']);
            } catch (err: unknown) {
                rejected = err;
            }
            expect(getExitCode(rejected)).toBe(1);
            expect(getStderr(rejected)).toContain('escapes target directory');
            await expect(fs.access(path.join(tmpDir, 'escape.txt'))).rejects.toThrow();
        });
    });
});
