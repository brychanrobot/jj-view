/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as cp from 'node:child_process';
import * as fsSync from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import { type BackendType, subscribe } from '@parcel/watcher';
import path from 'pathe';
import { isNodeErrorWithCode } from '../../utils/error-utils';
import { setRealpathSyncResolver } from '../uri-utils';
import {
    ALLOWED_FORGE_RPC_METHOD_SET,
    type FileStat,
    type ForgeRpcMethod,
    HELPER_ARGS_TOML_TOKEN,
    HELPER_EXECUTABLE_TOKEN,
    type HelperCommand,
    type HelperSubcommand,
    type HostForgeClient,
    type HostForgeRequestOptions,
    type HostFs,
    type HostPlatform,
    type HostProcess,
    type HostSystem,
    type HostWatcher,
    type ProcessExecOptions,
    ProcessExitError,
    type ProcessResult,
    ProcessTimeoutError,
    SCRATCH_DIR_TOKEN,
    type ScratchExecRequest,
    type ScratchExecResult,
    type TrackableProcess,
    type WatchEvent,
    type WatcherSubscription,
    type WatchOptions,
} from './host-system';

export const DEFAULT_KILL_GRACE_MS = 2_000;
const CLOSE_FALLBACK_AFTER_EXIT_MS = 500;
const DEFAULT_MAX_BUFFER_BYTES = 100 * 1024 * 1024;

function toNodeSignal(signal?: string | number): NodeJS.Signals | number {
    if (typeof signal === 'number') {
        return signal;
    }
    switch (signal) {
        case 'SIGKILL':
        case 'SIGINT':
        case 'SIGHUP':
        case 'SIGTERM':
            return signal;
        default:
            return 'SIGTERM';
    }
}

function isKillSignal(signal: NodeJS.Signals | number): boolean {
    return signal === 'SIGKILL' || signal === 9;
}

const HELPER_OS_MAP: Readonly<Record<string, string>> = {
    linux: 'linux',
    darwin: 'darwin',
    win32: 'windows',
};

const HELPER_ARCH_MAP: Readonly<Record<string, string>> = {
    x64: 'amd64',
    arm64: 'arm64',
};

const ALLOWED_HELPER_SUBCOMMANDS: ReadonlySet<string> = new Set(['batch-diff', 'batch-edit', 'conflict-capture']);

export function getHelperBinaryName(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
    const osName = HELPER_OS_MAP[platform];
    const archName = HELPER_ARCH_MAP[arch];
    if (!osName || !archName) {
        throw new Error(`Unsupported platform/arch for helper binary: ${platform}/${arch}`);
    }
    const ext = platform === 'win32' ? '.exe' : '';
    return `jj-view-helper-${osName}-${archName}${ext}`;
}

function escapeTomlStringInner(raw: string): string {
    const normalized = process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw;
    // JSON.stringify produces valid TOML basic-string escapes; TOML 1.0 also forbids unescaped DEL (0x7F).
    return JSON.stringify(normalized).slice(1, -1).replaceAll('\x7f', '\\u007f');
}

function signalProcessGroupOrChild(child: cp.ChildProcess, signal: NodeJS.Signals | number): boolean {
    const pid = child.pid;
    if (typeof pid === 'number' && pid > 0) {
        try {
            process.kill(-pid, signal);
            return true;
        } catch (err) {
            if (isNodeErrorWithCode(err, 'ESRCH')) {
                return false;
            }
            // Fall through to direct child.kill() on EPERM or unsupported group signaling
        }
    }
    try {
        return child.kill(signal);
    } catch {
        return false;
    }
}

export class NodeHostProcess implements HostProcess {
    constructor(
        private readonly fs: HostFs = new NodeHostFs(),
        private readonly killGraceMs: number = DEFAULT_KILL_GRACE_MS,
    ) {}

    async execFile(file: string, args: readonly string[], options?: ProcessExecOptions): Promise<ProcessResult> {
        if (options?.signal?.aborted) {
            throw new Error('Request aborted');
        }

        const isWin = process.platform === 'win32';
        const isWinJsScript = isWin && /\.(?:m|c)?js$/i.test(file);
        const execTarget = isWinJsScript ? process.execPath : file;
        const execArgs = isWinJsScript ? [file, ...args] : [...args];
        const maxBuffer = options?.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES;

        return new Promise<ProcessResult>((resolve, reject) => {
            const child = cp.spawn(execTarget, execArgs, {
                cwd: options?.cwd,
                env: options?.env ? { ...process.env, ...options.env } : process.env,
                detached: !isWin,
                windowsHide: isWin,
                stdio: ['ignore', 'pipe', 'pipe'],
            });

            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            let stdoutLen = 0;
            let stderrLen = 0;

            let maxBufferExceeded = false;
            let timedOut = false;
            let aborted = false;
            let killRequested = false;
            let settled = false;
            let escalationTimer: ReturnType<typeof setTimeout> | undefined;
            let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
            let closeFallbackTimer: ReturnType<typeof setTimeout> | undefined;

            const isChildDone = (): boolean => child.exitCode !== null || child.signalCode !== null;

            const terminateTree = (signal: NodeJS.Signals | number): boolean => {
                if (signal === 0) {
                    return signalProcessGroupOrChild(child, 0);
                }
                if (isChildDone()) {
                    return false;
                }
                killRequested = true;
                if (isWin) {
                    const pid = child.pid;
                    if (typeof pid === 'number' && pid > 0) {
                        cp.execFile(
                            'taskkill',
                            ['/T', '/F', '/PID', String(pid)],
                            { windowsHide: true, timeout: this.killGraceMs },
                            (err) => {
                                if (err && !isChildDone()) {
                                    try {
                                        child.kill();
                                    } catch {}
                                }
                            },
                        );
                        return true;
                    }
                    try {
                        return child.kill();
                    } catch {
                        return false;
                    }
                }

                const sent = signalProcessGroupOrChild(child, signal);
                if (!isKillSignal(signal) && escalationTimer === undefined) {
                    escalationTimer = setTimeout(() => {
                        escalationTimer = undefined;
                        if (child.stdout?.destroyed !== true || child.stderr?.destroyed !== true || !isChildDone()) {
                            signalProcessGroupOrChild(child, 'SIGKILL');
                        }
                    }, this.killGraceMs);
                    escalationTimer.unref?.();
                }
                return sent;
            };

            const onAbort = (): void => {
                if (settled || maxBufferExceeded) {
                    return;
                }
                aborted = true;
                if (timeoutTimer !== undefined) {
                    clearTimeout(timeoutTimer);
                    timeoutTimer = undefined;
                }
                terminateTree('SIGTERM');
            };

            const onStdoutData = (chunk: Buffer | string): void => appendChunk('stdout', chunk);
            const onStderrData = (chunk: Buffer | string): void => appendChunk('stderr', chunk);

            const cleanup = (): void => {
                if (timeoutTimer !== undefined) {
                    clearTimeout(timeoutTimer);
                    timeoutTimer = undefined;
                }
                if (escalationTimer !== undefined) {
                    clearTimeout(escalationTimer);
                    escalationTimer = undefined;
                }
                if (closeFallbackTimer !== undefined) {
                    clearTimeout(closeFallbackTimer);
                    closeFallbackTimer = undefined;
                }
                if (options?.signal) {
                    options.signal.removeEventListener('abort', onAbort);
                }
                child.stdout?.removeListener('data', onStdoutData);
                child.stderr?.removeListener('data', onStderrData);
                if (child.stdout && !child.stdout.destroyed) {
                    child.stdout.destroy();
                }
                if (child.stderr && !child.stderr.destroyed) {
                    child.stderr.destroy();
                }
            };

            const readStdout = (): string => Buffer.concat(stdoutChunks).toString('utf8');
            const readStderr = (): string => Buffer.concat(stderrChunks).toString('utf8');

            const settle = (exitCode: number | null, signalCode: NodeJS.Signals | null): void => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();

                const stdoutStr = readStdout();
                const stderrStr = readStderr();
                if (timedOut) {
                    const timeoutMs = options?.timeout ?? 0;
                    reject(
                        new ProcessTimeoutError(
                            `Command timed out after ${timeoutMs}ms`,
                            timeoutMs,
                            stdoutStr,
                            stderrStr,
                        ),
                    );
                    return;
                }
                if (maxBufferExceeded) {
                    reject(
                        new ProcessExitError(
                            'stdout/stderr maxBuffer length exceeded',
                            typeof exitCode === 'number' ? exitCode : 1,
                            stdoutStr,
                            stderrStr,
                        ),
                    );
                    return;
                }
                if (aborted) {
                    reject(new Error('Request aborted'));
                    return;
                }
                if (exitCode !== 0 || signalCode !== null) {
                    const code = typeof exitCode === 'number' ? exitCode : 1;
                    reject(
                        new ProcessExitError(
                            `Command failed: ${execTarget} ${execArgs.join(' ')}`,
                            code,
                            stdoutStr,
                            stderrStr,
                        ),
                    );
                    return;
                }
                resolve({
                    stdout: stdoutStr,
                    stderr: stderrStr,
                    exitCode: 0,
                });
            };

            const appendChunk = (target: 'stdout' | 'stderr', raw: Buffer | string): void => {
                if (settled || maxBufferExceeded) {
                    return;
                }
                const chunks = target === 'stdout' ? stdoutChunks : stderrChunks;
                const currentLen = target === 'stdout' ? stdoutLen : stderrLen;
                const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                const pushSlice = (slice: Buffer): void => {
                    chunks.push(slice);
                    if (target === 'stdout') {
                        stdoutLen += slice.length;
                    } else {
                        stderrLen += slice.length;
                    }
                };
                if (currentLen + chunk.length > maxBuffer) {
                    const remaining = maxBuffer - currentLen;
                    if (remaining > 0) {
                        pushSlice(chunk.subarray(0, remaining));
                    }
                    maxBufferExceeded = true;
                    if (timeoutTimer !== undefined) {
                        clearTimeout(timeoutTimer);
                        timeoutTimer = undefined;
                    }
                    terminateTree('SIGTERM');
                    return;
                }
                pushSlice(chunk);
            };

            child.stdout?.on('data', onStdoutData);
            child.stderr?.on('data', onStderrData);

            child.once('error', (err: Error) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                reject(new ProcessExitError(err.message, 1, readStdout(), readStderr()));
            });

            child.once('exit', (exitCode: number | null, signalCode: NodeJS.Signals | null) => {
                if (timeoutTimer !== undefined) {
                    clearTimeout(timeoutTimer);
                    timeoutTimer = undefined;
                }
                // Keep escalationTimer armed until 'close' if SIGTERM was sent so any
                // SIGTERM-trapping grandchild holding inherited stdio FDs receives SIGKILL.
                const fallbackDelay =
                    escalationTimer !== undefined
                        ? this.killGraceMs + CLOSE_FALLBACK_AFTER_EXIT_MS
                        : CLOSE_FALLBACK_AFTER_EXIT_MS;
                if (closeFallbackTimer === undefined && !settled) {
                    closeFallbackTimer = setTimeout(() => {
                        closeFallbackTimer = undefined;
                        settle(exitCode, signalCode);
                    }, fallbackDelay);
                    closeFallbackTimer.unref?.();
                }
            });

            child.once('close', (exitCode: number | null, signalCode: NodeJS.Signals | null) => {
                settle(exitCode, signalCode);
            });

            if (options?.timeout !== undefined && options.timeout > 0) {
                timeoutTimer = setTimeout(() => {
                    timeoutTimer = undefined;
                    if (settled || aborted || maxBufferExceeded) {
                        return;
                    }
                    timedOut = true;
                    terminateTree('SIGTERM');
                }, options.timeout);
                timeoutTimer.unref?.();
            }

            if (options?.signal) {
                options.signal.addEventListener('abort', onAbort, { once: true });
            }

            if (options?.onSpawn) {
                const trackable: TrackableProcess = {
                    get pid() {
                        return child.pid;
                    },
                    get killed() {
                        return killRequested || child.killed;
                    },
                    get exitCode() {
                        return child.exitCode;
                    },
                    get signalCode() {
                        return child.signalCode;
                    },
                    kill: (signal?: string | number) => terminateTree(toNodeSignal(signal)),
                };
                try {
                    options.onSpawn(trackable);
                } catch (err) {
                    if (!settled) {
                        settled = true;
                        terminateTree('SIGTERM');
                        cleanup();
                        reject(err instanceof Error ? err : new Error(String(err)));
                    }
                }
            }
        });
    }

    async execFileInScratchDir(request: ScratchExecRequest): Promise<ScratchExecResult> {
        const helperCmd = request.helper ? await this.getHelperCommand(request.helper) : undefined;
        const scratchDir = await this.fs.mkdtemp(path.join(this.fs.tempDir, request.scratchPrefix));

        try {
            for (const subdir of request.subdirs) {
                await this.fs.mkdir(path.join(scratchDir, subdir), { recursive: true });
            }
            const scratchDirArg = escapeTomlStringInner(scratchDir);
            const helperExeArg = helperCmd ? escapeTomlStringInner(helperCmd.executable) : '';
            const helperArgsToml = helperCmd
                ? helperCmd.args.map((a) => `"${escapeTomlStringInner(a)}"`).join(', ')
                : '';
            const replacements = new Map<string, string>([
                [SCRATCH_DIR_TOKEN, scratchDirArg],
                [HELPER_EXECUTABLE_TOKEN, helperExeArg],
                [HELPER_ARGS_TOML_TOKEN, helperArgsToml],
            ]);
            const args = request.args.map((arg) =>
                arg.replace(
                    /\{\{(?:scratchDir|helperExecutable|helperArgsToml)\}\}/g,
                    (token) => replacements.get(token) ?? token,
                ),
            );

            let result: ProcessResult;
            try {
                result = await this.execFile(request.file, args, request.options);
            } catch (err) {
                if (!(err instanceof ProcessExitError)) {
                    throw err;
                }
                result = { stdout: err.stdout, stderr: err.stderr, exitCode: err.exitCode };
            }

            if (request.options?.signal?.aborted) {
                throw new Error('Request aborted');
            }

            const markerPresent = request.completionMarker
                ? await this.fs.exists(path.join(scratchDir, request.completionMarker))
                : false;
            return { ...result, scratchDir, markerPresent };
        } catch (err) {
            await this.fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
            throw err;
        }
    }

    async getHelperCommand(subcommand: HelperSubcommand): Promise<HelperCommand> {
        if (!ALLOWED_HELPER_SUBCOMMANDS.has(subcommand)) {
            throw new Error(`Unknown helper subcommand: ${subcommand}`);
        }
        const binaryName = getHelperBinaryName();
        const candidates = [
            path.join(__dirname, 'helper', binaryName),
            path.join(__dirname, '..', 'dist', 'helper', binaryName),
            path.join(__dirname, '..', '..', '..', 'dist', 'helper', binaryName),
        ];
        for (const candidate of candidates) {
            let isFile = false;
            try {
                isFile = fsSync.statSync(candidate).isFile();
            } catch {
                continue;
            }
            if (!isFile) {
                continue;
            }
            if (process.platform !== 'win32') {
                try {
                    fsSync.accessSync(candidate, fsSync.constants.X_OK);
                } catch {
                    try {
                        fsSync.chmodSync(candidate, 0o755);
                    } catch {
                        // Best-effort chmod if packaged without execute bit.
                    }
                }
            }
            return { executable: candidate, args: [subcommand] };
        }
        throw new Error(
            `Helper binary (${binaryName}) for "${subcommand}" not found in candidates: ${candidates.join(', ')}`,
        );
    }
}

export class NodeHostFs implements HostFs {
    constructor(public readonly tempDir: string = os.tmpdir()) {}

    async readTextFile(filePath: string): Promise<string> {
        return fsPromises.readFile(filePath, 'utf8');
    }

    async readTextFiles(paths: readonly string[]): Promise<(string | null)[]> {
        return Promise.all(
            paths.map(async (filePath) => {
                try {
                    return await fsPromises.readFile(filePath, 'utf8');
                } catch (err) {
                    if (isNodeErrorWithCode(err, 'ENOENT')) {
                        return null;
                    }
                    throw err;
                }
            }),
        );
    }

    async readBinaryFile(filePath: string): Promise<Uint8Array> {
        const buf = await fsPromises.readFile(filePath);
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }

    async writeTextFile(filePath: string, content: string): Promise<void> {
        await fsPromises.writeFile(filePath, content, 'utf8');
    }

    async writeBinaryFile(filePath: string, content: Uint8Array): Promise<void> {
        await fsPromises.writeFile(filePath, content);
    }

    async mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void> {
        await fsPromises.mkdir(dirPath, options);
    }

    async stat(targetPath: string): Promise<FileStat> {
        const s = await fsPromises.stat(targetPath);
        return {
            isFile: () => s.isFile(),
            isDirectory: () => s.isDirectory(),
            isSymbolicLink: () => s.isSymbolicLink(),
            mtimeMs: s.mtimeMs,
            size: s.size,
        };
    }

    async lstat(targetPath: string): Promise<FileStat> {
        const s = await fsPromises.lstat(targetPath);
        return {
            isFile: () => s.isFile(),
            isDirectory: () => s.isDirectory(),
            isSymbolicLink: () => s.isSymbolicLink(),
            mtimeMs: s.mtimeMs,
            size: s.size,
        };
    }

    async readdir(dirPath: string): Promise<string[]> {
        return fsPromises.readdir(dirPath);
    }

    async exists(targetPath: string): Promise<boolean> {
        try {
            await fsPromises.stat(targetPath);
            return true;
        } catch {
            return false;
        }
    }

    existsSync(targetPath: string): boolean {
        return fsSync.existsSync(targetPath);
    }

    async realpath(targetPath: string): Promise<string> {
        return fsPromises.realpath(targetPath);
    }

    realpathSync(targetPath: string): string {
        return fsSync.realpathSync(targetPath);
    }

    async mkdtemp(prefix: string): Promise<string> {
        const fullPrefix = path.isAbsolute(prefix) ? prefix : path.join(this.tempDir, prefix);
        return fsPromises.mkdtemp(fullPrefix);
    }

    async rm(targetPath: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
        await fsPromises.rm(targetPath, options);
    }

    async unlink(targetPath: string): Promise<void> {
        await fsPromises.unlink(targetPath);
    }
}

export class NodeHostWatcher implements HostWatcher {
    async watch(
        dirPath: string,
        callback: (err: Error | null, events: WatchEvent[]) => void,
        options?: WatchOptions,
    ): Promise<WatcherSubscription> {
        const parcelOptions: { ignore?: string[]; backend?: BackendType } = {};
        if (options?.ignore) {
            parcelOptions.ignore = [...options.ignore];
        }
        if (options?.backend) {
            parcelOptions.backend = options.backend as BackendType;
        }
        const subscription = await subscribe(
            dirPath,
            (err, events) => {
                if (err) {
                    callback(err, []);
                    return;
                }
                const mappedEvents: WatchEvent[] = events.map((e) => ({
                    path: e.path,
                    type: e.type,
                }));
                callback(null, mappedEvents);
            },
            parcelOptions,
        );

        let unsubscribed = false;
        return {
            unsubscribe: async () => {
                if (unsubscribed) {
                    return;
                }
                unsubscribed = true;
                let timeoutId: ReturnType<typeof setTimeout> | undefined;
                try {
                    const unsubPromise = Promise.resolve(subscription.unsubscribe());
                    unsubPromise.catch(() => {});
                    await Promise.race([
                        unsubPromise,
                        new Promise<void>((resolve) => {
                            timeoutId = setTimeout(resolve, 2000);
                            timeoutId.unref?.();
                        }),
                    ]);
                } catch {
                    // Ignore errors during unsubscribe
                } finally {
                    if (timeoutId !== undefined) {
                        clearTimeout(timeoutId);
                    }
                }
            },
        };
    }
}

const DEFAULT_FORGE_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_FORGE_STDERR_TAIL_BYTES = 4096;
const MAX_FORGE_STDOUT_LINE_BYTES = 50 * 1024 * 1024; // 50 MiB

interface PendingForgeRpc {
    readonly resolve: (value: unknown) => void;
    readonly reject: (err: Error) => void;
    readonly cleanup: () => void;
}

interface JsonRpcErrorPayload {
    readonly code?: number;
    readonly message?: string;
}

interface JsonRpcResponseEnvelope {
    readonly id?: unknown;
    readonly result?: unknown;
    readonly error?: JsonRpcErrorPayload;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function parseForgeResponseEnvelope(line: string): JsonRpcResponseEnvelope | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(line);
    } catch {
        return undefined;
    }
    if (!isRecord(parsed)) {
        return undefined;
    }
    const rawError = parsed.error;
    let error: JsonRpcErrorPayload | undefined;
    if (isRecord(rawError)) {
        error = {
            code: typeof rawError.code === 'number' ? rawError.code : undefined,
            message: typeof rawError.message === 'string' ? rawError.message : undefined,
        };
    }
    return {
        id: parsed.id,
        result: parsed.result,
        error,
    };
}

function resolveExecutableOnPath(command: string): string | undefined {
    if (command.includes('/') || command.includes('\\')) {
        return command;
    }
    const pathEnv = process.env.PATH ?? '';
    const delimiter = process.platform === 'win32' ? ';' : ':';
    const dirs = pathEnv.split(delimiter).filter((dir) => dir.length > 0);
    const extensions =
        process.platform === 'win32'
            ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter((ext) => ext.length > 0)
            : [''];
    const hasExtension = process.platform === 'win32' && /\.[a-z0-9]+$/i.test(command);
    const candidates = hasExtension ? [''] : extensions;

    for (const dir of dirs) {
        for (const ext of candidates) {
            const fullPath = path.join(dir, `${command}${ext}`);
            try {
                if (fsSync.statSync(fullPath).isFile()) {
                    return fullPath;
                }
            } catch {
                // Continue searching PATH
            }
        }
    }
    return undefined;
}

class NodeForgeSession {
    public readonly command: string;
    public readonly mtimeMs: number | undefined;
    private readonly child: cp.ChildProcessWithoutNullStreams;
    private readonly pending = new Map<number, PendingForgeRpc>();
    private nextId = 1;
    private stderrTail = '';
    private stdoutChunks: Buffer[] = [];
    private stdoutBufferedBytes = 0;
    private dead = false;
    private lastActivityMs = Date.now();
    private readonly idleTimer: ReturnType<typeof setInterval> | undefined;
    private killTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly exitPromise: Promise<void>;
    private resolveExit!: () => void;

    constructor(
        command: string,
        mtimeMs: number | undefined,
        idleTimeoutMs: number,
        private readonly onClosed: (session: NodeForgeSession) => void,
    ) {
        this.command = command;
        this.mtimeMs = mtimeMs;
        this.exitPromise = new Promise<void>((resolve) => {
            this.resolveExit = resolve;
        });

        const isWinJsScript = process.platform === 'win32' && /\.(?:m|c)?js$/i.test(command);
        const execTarget = isWinJsScript ? process.execPath : command;
        const execArgs = isWinJsScript ? [command, 'serve'] : ['serve'];
        const spawnEnv =
            isWinJsScript && 'electron' in process.versions
                ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
                : process.env;

        this.child = cp.spawn(execTarget, execArgs, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: spawnEnv,
        });

        this.child.stdout.on('data', (chunk: Buffer) => this.handleStdoutChunk(chunk));

        this.child.stderr.on('data', (chunk: Buffer) => {
            this.stderrTail += chunk.toString('utf8');
            if (this.stderrTail.length > MAX_FORGE_STDERR_TAIL_BYTES) {
                this.stderrTail = this.stderrTail.slice(-MAX_FORGE_STDERR_TAIL_BYTES);
            }
        });

        this.child.stdin.on('error', () => {
            // Broken pipe errors are handled via the close/exit lifecycle.
        });

        this.child.on('error', (err) => {
            this.clearKillTimer();
            this.handleExit(`failed to start forge daemon "${this.command}": ${err.message}`);
            this.resolveExit();
        });

        this.child.on('close', (code, signal) => {
            this.clearKillTimer();
            const detail = this.stderrTail.trim();
            const exitSummary = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
            const message = detail
                ? `forge daemon exited (${exitSummary}): ${detail}`
                : `forge daemon exited (${exitSummary})`;
            this.handleExit(message);
            this.resolveExit();
        });

        if (idleTimeoutMs > 0) {
            const checkMs = Math.max(50, Math.min(60_000, Math.floor(idleTimeoutMs / 2)));
            this.idleTimer = setInterval(() => {
                if (this.pending.size === 0 && Date.now() - this.lastActivityMs >= idleTimeoutMs) {
                    void this.shutdown();
                }
            }, checkMs);
            this.idleTimer.unref();
        }
    }

    public get isDead(): boolean {
        return this.dead;
    }

    public get inFlightCount(): number {
        return this.pending.size;
    }

    private clearKillTimer(): void {
        if (this.killTimer !== undefined) {
            clearTimeout(this.killTimer);
            this.killTimer = undefined;
        }
    }

    private handleStdoutChunk(chunk: Buffer): void {
        let offset = 0;
        while (offset < chunk.length && !this.dead) {
            const newlineIdx = chunk.indexOf(0x0a, offset);
            if (newlineIdx === -1) {
                const rest = offset === 0 ? chunk : chunk.subarray(offset);
                this.stdoutBufferedBytes += rest.length;
                if (this.stdoutBufferedBytes > MAX_FORGE_STDOUT_LINE_BYTES) {
                    this.abortOnOversizedOutput();
                    return;
                }
                this.stdoutChunks.push(rest);
                return;
            }

            const piece = chunk.subarray(offset, newlineIdx);
            const totalLen = this.stdoutBufferedBytes + piece.length;
            if (totalLen > MAX_FORGE_STDOUT_LINE_BYTES) {
                this.abortOnOversizedOutput();
                return;
            }

            let lineBuf: Buffer;
            if (this.stdoutChunks.length === 0) {
                lineBuf = piece;
            } else {
                this.stdoutChunks.push(piece);
                lineBuf = Buffer.concat(this.stdoutChunks, totalLen);
                this.stdoutChunks = [];
                this.stdoutBufferedBytes = 0;
            }

            const line = lineBuf.toString('utf8').replace(/\r$/, '');
            this.handleStdoutLine(line);
            offset = newlineIdx + 1;
        }
    }

    private abortOnOversizedOutput(): void {
        this.stdoutChunks = [];
        this.stdoutBufferedBytes = 0;
        this.handleExit(`forge daemon response exceeded ${MAX_FORGE_STDOUT_LINE_BYTES} bytes`);
        try {
            this.child.stdin.end();
        } catch {
            // Ignore errors closing stdin
        }
        if (this.child.exitCode === null && this.child.signalCode === null) {
            this.child.kill();
        }
    }

    private handleStdoutLine(line: string): void {
        const trimmed = line.trim();
        if (!trimmed) {
            return;
        }
        const env = parseForgeResponseEnvelope(trimmed);
        if (!env || typeof env.id !== 'number') {
            return;
        }

        const entry = this.pending.get(env.id);
        if (!entry) {
            return;
        }
        this.pending.delete(env.id);
        entry.cleanup();
        this.lastActivityMs = Date.now();

        if (env.error) {
            entry.reject(new Error(env.error.message || `Forge adapter error (${env.error.code ?? -32000})`));
            return;
        }
        entry.resolve(env.result);
    }

    private handleExit(reason: string): void {
        if (this.dead) {
            return;
        }
        this.dead = true;
        if (this.idleTimer) {
            clearInterval(this.idleTimer);
        }
        this.stdoutChunks = [];
        this.stdoutBufferedBytes = 0;
        const err = new Error(reason);
        for (const [id, entry] of this.pending.entries()) {
            this.pending.delete(id);
            entry.cleanup();
            entry.reject(err);
        }
        this.onClosed(this);
    }

    private writeRawLine(line: string): boolean {
        if (this.dead || this.child.stdin.destroyed || !this.child.stdin.writable) {
            return false;
        }
        try {
            this.child.stdin.write(line);
            return true;
        } catch {
            return false;
        }
    }

    public call(
        method: ForgeRpcMethod,
        params: Record<string, unknown>,
        options?: HostForgeRequestOptions,
    ): Promise<{ value: unknown } | { retryable: true; error: Error }> {
        if (this.dead) {
            return Promise.resolve({ retryable: true, error: new Error('forge daemon is not running') });
        }
        if (options?.signal?.aborted) {
            return Promise.reject(new Error('Operation aborted'));
        }

        const id = this.nextId++;
        let serialized: string;
        try {
            serialized = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return Promise.reject(new Error(`Failed to serialize forge request "${method}": ${msg}`));
        }

        this.lastActivityMs = Date.now();

        return new Promise((resolve, reject) => {
            let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

            const cancelRequest = (reason: string): void => {
                const entry = this.pending.get(id);
                if (!entry) {
                    return;
                }
                this.lastActivityMs = Date.now();
                this.pending.delete(id);
                entry.cleanup();
                this.writeRawLine(`${JSON.stringify({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })}\n`);
                reject(new Error(reason));
            };

            const onAbort = (): void => {
                cancelRequest('Operation aborted');
            };

            const cleanup = (): void => {
                if (timeoutHandle !== undefined) {
                    clearTimeout(timeoutHandle);
                    timeoutHandle = undefined;
                }
                if (options?.signal) {
                    options.signal.removeEventListener('abort', onAbort);
                }
            };

            if (options?.timeout && options.timeout > 0) {
                timeoutHandle = setTimeout(() => {
                    cancelRequest(`Forge daemon request "${method}" timed out after ${options.timeout}ms`);
                }, options.timeout);
                timeoutHandle.unref();
            }

            if (options?.signal) {
                options.signal.addEventListener('abort', onAbort, { once: true });
            }

            this.pending.set(id, {
                resolve: (value) => resolve({ value }),
                reject,
                cleanup,
            });

            const wrote = this.writeRawLine(serialized);

            if (!wrote) {
                const entry = this.pending.get(id);
                if (entry) {
                    this.pending.delete(id);
                    entry.cleanup();
                }
                resolve({ retryable: true, error: new Error('failed to write to forge daemon stdin') });
            }
        });
    }

    public shutdown(): Promise<void> {
        if (!this.dead) {
            this.dead = true;
            if (this.idleTimer) {
                clearInterval(this.idleTimer);
            }
            this.stdoutChunks = [];
            this.stdoutBufferedBytes = 0;
            try {
                this.child.stdin.end();
            } catch {
                // Ignore errors closing stdin
            }
            if (this.child.exitCode === null && this.child.signalCode === null) {
                this.killTimer = setTimeout(() => {
                    if (this.child.exitCode === null && this.child.signalCode === null) {
                        this.child.kill();
                    }
                }, 1500);
                this.killTimer.unref();
            }

            const err = new Error('forge daemon shut down');
            for (const [id, entry] of this.pending.entries()) {
                this.pending.delete(id);
                entry.cleanup();
                entry.reject(err);
            }
            this.onClosed(this);
        }
        return this.exitPromise;
    }
}

export interface NodeForgeClientOptions {
    readonly idleTimeoutMs?: number;
}

export class NodeForgeClient implements HostForgeClient {
    private readonly idleTimeoutMs: number;
    private activeSession: NodeForgeSession | undefined;
    private readonly drainingSessions = new Set<Promise<void>>();
    private disposed = false;

    constructor(options?: NodeForgeClientOptions) {
        this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_FORGE_IDLE_TIMEOUT_MS;
    }

    private statMtime(command: string): number | undefined {
        const resolved = resolveExecutableOnPath(command);
        if (!resolved) {
            return undefined;
        }
        try {
            return fsSync.statSync(resolved).mtimeMs;
        } catch {
            return undefined;
        }
    }

    private trackShutdown(session: NodeForgeSession): Promise<void> {
        const p = session.shutdown();
        this.drainingSessions.add(p);
        void p.finally(() => {
            this.drainingSessions.delete(p);
        });
        return p;
    }

    private getOrStartSession(command: string): NodeForgeSession {
        if (this.disposed) {
            throw new Error('Forge client has been disposed');
        }

        const currentMtime = this.statMtime(command);
        if (this.activeSession) {
            const sameCommand = this.activeSession.command === command;
            const binaryUpgraded =
                currentMtime !== undefined &&
                this.activeSession.mtimeMs !== undefined &&
                currentMtime !== this.activeSession.mtimeMs;

            if (
                !this.activeSession.isDead &&
                sameCommand &&
                (!binaryUpgraded || this.activeSession.inFlightCount > 0)
            ) {
                return this.activeSession;
            }
            const stale = this.activeSession;
            this.activeSession = undefined;
            void this.trackShutdown(stale);
        }

        const session = new NodeForgeSession(command, currentMtime, this.idleTimeoutMs, (closed) => {
            if (this.activeSession === closed) {
                this.activeSession = undefined;
            }
        });
        this.activeSession = session;
        return session;
    }

    public async request(
        command: string,
        method: ForgeRpcMethod,
        params: Record<string, unknown>,
        options?: HostForgeRequestOptions,
    ): Promise<unknown> {
        const trimmedCommand = command.trim();
        if (!trimmedCommand) {
            throw new Error('Forge adapter command must not be empty');
        }
        if (!ALLOWED_FORGE_RPC_METHOD_SET.has(method)) {
            throw new Error(`Forge method "${method}" is not permitted`);
        }

        for (let attempt = 0; attempt < 2; attempt++) {
            const session = this.getOrStartSession(trimmedCommand);
            const outcome = await session.call(method, params, options);
            if ('retryable' in outcome) {
                if (this.activeSession === session) {
                    this.activeSession = undefined;
                }
                void this.trackShutdown(session);
                if (attempt === 0 && !options?.signal?.aborted) {
                    continue;
                }
                throw outcome.error;
            }
            return outcome.value;
        }

        throw new Error(`Forge daemon request "${method}" failed after retry`);
    }

    public async dispose(): Promise<void> {
        this.disposed = true;
        if (this.activeSession) {
            const session = this.activeSession;
            this.activeSession = undefined;
            this.trackShutdown(session);
        }
        await Promise.all(Array.from(this.drainingSessions));
    }
}

export class NodeHostSystem implements HostSystem {
    public readonly process: HostProcess;
    public readonly fs: HostFs;
    public readonly watcher: HostWatcher;
    public readonly forge: HostForgeClient;
    public readonly platform: HostPlatform;

    constructor(options?: {
        process?: HostProcess;
        fs?: HostFs;
        watcher?: HostWatcher;
        forge?: HostForgeClient;
    }) {
        this.fs = options?.fs ?? new NodeHostFs();
        this.process = options?.process ?? new NodeHostProcess(this.fs);
        this.watcher = options?.watcher ?? new NodeHostWatcher();
        this.forge = options?.forge ?? new NodeForgeClient();
        const rawPlatform = process.platform;
        this.platform = rawPlatform === 'win32' || rawPlatform === 'darwin' ? rawPlatform : 'linux';
        setRealpathSyncResolver(fsSync.realpathSync);
    }
}
