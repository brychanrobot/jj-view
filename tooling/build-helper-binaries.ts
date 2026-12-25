/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface HelperBuildTarget {
    readonly os: string;
    readonly arch: string;
    readonly ext: string;
}

export const TARGETS: readonly HelperBuildTarget[] = [
    { os: 'linux', arch: 'amd64', ext: '' },
    { os: 'linux', arch: 'arm64', ext: '' },
    { os: 'darwin', arch: 'amd64', ext: '' },
    { os: 'darwin', arch: 'arm64', ext: '' },
    { os: 'windows', arch: 'amd64', ext: '.exe' },
    { os: 'windows', arch: 'arm64', ext: '.exe' },
];

const PLATFORM_TO_GOOS: Readonly<Record<string, string>> = {
    linux: 'linux',
    darwin: 'darwin',
    win32: 'windows',
};

const ARCH_TO_GOARCH: Readonly<Record<string, string>> = {
    x64: 'amd64',
    arm64: 'arm64',
};

function resolveRootDir(rootDir?: string): string {
    if (rootDir) {
        return rootDir;
    }
    const currentFile = fileURLToPath(import.meta.url);
    return path.resolve(path.dirname(currentFile), '..');
}

function getHostTarget(): HelperBuildTarget {
    const hostOs = PLATFORM_TO_GOOS[process.platform];
    const hostArch = ARCH_TO_GOARCH[process.arch];
    const target = TARGETS.find((t) => t.os === hostOs && t.arch === hostArch);
    if (!target) {
        throw new Error(`Unsupported host platform/arch for helper binary: ${process.platform}/${process.arch}`);
    }
    return target;
}

export function getHelperBinaryName(target: HelperBuildTarget): string {
    return `jj-view-helper-${target.os}-${target.arch}${target.ext}`;
}

export function getHostHelperBinaryPath(rootDir?: string): string {
    const resolvedRoot = resolveRootDir(rootDir);
    return path.join(resolvedRoot, 'dist', 'helper', getHelperBinaryName(getHostTarget()));
}

function compileTarget(rootDir: string, outPath: string, target: HelperBuildTarget): void {
    console.log(`[build-helper-binaries] Compiling ${getHelperBinaryName(target)}...`);
    cp.execFileSync('go', ['build', '-trimpath', '-ldflags', '-s -w', '-o', outPath, './cmd/jj-view-helper'], {
        cwd: rootDir,
        stdio: 'inherit',
        env: {
            ...process.env,
            CGO_ENABLED: '0',
            GOOS: target.os,
            GOARCH: target.arch,
        },
    });
    if (target.os !== 'windows') {
        fs.chmodSync(outPath, 0o755);
    }
}

export function buildHostHelperBinary(rootDir?: string): string {
    const resolvedRoot = resolveRootDir(rootDir);
    const outDir = path.join(resolvedRoot, 'dist', 'helper');
    fs.mkdirSync(outDir, { recursive: true });

    const target = getHostTarget();
    const binaryName = getHelperBinaryName(target);
    const binaryPath = path.join(outDir, binaryName);
    const tmpPath = path.join(outDir, `.${binaryName}.tmp-${process.pid}-${Date.now()}`);

    try {
        compileTarget(resolvedRoot, tmpPath, target);
        fs.renameSync(tmpPath, binaryPath);
    } finally {
        if (fs.existsSync(tmpPath)) {
            fs.rmSync(tmpPath, { force: true });
        }
    }
    return binaryPath;
}

export function buildAllHelperBinaries(rootDir?: string): void {
    const resolvedRoot = resolveRootDir(rootDir);
    const distDir = path.join(resolvedRoot, 'dist');
    const outDir = path.join(distDir, 'helper');
    const stagingDir = path.join(distDir, `.helper-staging-${process.pid}-${Date.now()}`);

    fs.mkdirSync(stagingDir, { recursive: true });
    try {
        const staged: Array<{ binaryName: string; stagedPath: string }> = [];
        for (const target of TARGETS) {
            const binaryName = getHelperBinaryName(target);
            const stagedPath = path.join(stagingDir, binaryName);
            compileTarget(resolvedRoot, stagedPath, target);
            const sizeKb = (fs.statSync(stagedPath).size / 1024).toFixed(0);
            console.log(`  - ${binaryName} (${sizeKb} KB)`);
            staged.push({ binaryName, stagedPath });
        }

        fs.mkdirSync(outDir, { recursive: true });
        for (const item of staged) {
            fs.renameSync(item.stagedPath, path.join(outDir, item.binaryName));
        }
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
}

function isExecutedDirectly(): boolean {
    const entry = process.argv[1];
    if (!entry) {
        return false;
    }
    const resolvedEntry = path.resolve(entry);
    const currentFile = fileURLToPath(import.meta.url);
    if (process.platform === 'win32') {
        return resolvedEntry.toLowerCase() === currentFile.toLowerCase();
    }
    return resolvedEntry === currentFile;
}

if (isExecutedDirectly()) {
    try {
        if (process.argv.includes('--all')) {
            buildAllHelperBinaries();
        } else {
            buildHostHelperBinary();
        }
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[build-helper-binaries] Build failed: ${message}`);
        process.exit(1);
    }
}
