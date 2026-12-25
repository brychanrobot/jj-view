/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export interface TrackableProcess {
    readonly pid?: number;
    readonly killed?: boolean;
    readonly exitCode?: number | null;
    readonly signalCode?: string | null;
    kill?(signal?: string | number): boolean;
}

export interface ProcessExecOptions {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly timeout?: number;
    readonly signal?: AbortSignal;
    readonly maxBuffer?: number;
    readonly onSpawn?: (proc: TrackableProcess) => void;
}

export interface ProcessResult {
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number;
}

/**
 * Extra time the remote client waits beyond `params.timeout` so the Go daemon
 * can finish process-group termination (SIGTERM grace, SIGKILL/taskkill, WaitDelay,
 * and scratch cleanup) before the browser aborts the RPC.
 */
export const REMOTE_KILL_HEADROOM_MS = 10_000;

export class ProcessExitError extends Error {
    constructor(
        message: string,
        public readonly exitCode: number,
        public readonly stdout: string,
        public readonly stderr: string,
        public readonly timedOut: boolean = false,
    ) {
        super(message);
        this.name = 'ProcessExitError';
    }
}

export class ProcessTimeoutError extends Error {
    constructor(
        message: string,
        public readonly timeoutMs: number,
        public readonly stdout: string,
        public readonly stderr: string,
    ) {
        super(message);
        this.name = 'ProcessTimeoutError';
    }
}

export type HelperSubcommand = 'batch-diff' | 'batch-edit' | 'conflict-capture';

export interface HelperCommand {
    readonly executable: string;
    readonly args: readonly string[];
}

/** Placeholder in {@link ScratchExecRequest.args} replaced by the host with the TOML-basic-string-inner-escaped scratch directory path. */
export const SCRATCH_DIR_TOKEN = '{{scratchDir}}';
/** Placeholder in {@link ScratchExecRequest.args} replaced by the host with the TOML-basic-string-inner-escaped helper executable path. */
export const HELPER_EXECUTABLE_TOKEN = '{{helperExecutable}}';
/**
 * Placeholder in {@link ScratchExecRequest.args} replaced by the host with TOML-quoted helper leading args.
 * Must only be used when {@link ScratchExecRequest.helper} is set.
 */
export const HELPER_ARGS_TOML_TOKEN = '{{helperArgsToml}}';

/**
 * Describes a process run that needs a fresh scratch directory. The host performs
 * mkdtemp + mkdir(subdirs) + helper resolution + exec + marker check as a
 * single operation so remote hosts pay one round trip instead of six.
 */
export interface ScratchExecRequest {
    readonly file: string;
    /** Arguments; occurrences of {@link SCRATCH_DIR_TOKEN}, {@link HELPER_EXECUTABLE_TOKEN}, and {@link HELPER_ARGS_TOML_TOKEN} are substituted by the host. */
    readonly args: readonly string[];
    /** Prefix for the scratch directory name, created under the host's temp dir. */
    readonly scratchPrefix: string;
    /** Subdirectories (relative to the scratch dir) created before the process runs. */
    readonly subdirs: readonly string[];
    /** Helper subcommand whose resolved command replaces {@link HELPER_EXECUTABLE_TOKEN} and {@link HELPER_ARGS_TOML_TOKEN}. */
    readonly helper?: HelperSubcommand;
    /** Path relative to the scratch dir whose existence after exec is reported as `markerPresent`. */
    readonly completionMarker?: string;
    readonly options?: ProcessExecOptions;
}

/**
 * Result of {@link HostProcess.execFileInScratchDir}. Unlike `execFile`, a non-zero
 * exit does not reject: callers decide using `exitCode` and `markerPresent`.
 */
export interface ScratchExecResult extends ProcessResult {
    readonly scratchDir: string;
    readonly markerPresent: boolean;
}

export interface HostProcess {
    execFile(file: string, args: readonly string[], options?: ProcessExecOptions): Promise<ProcessResult>;
    execFileInScratchDir(request: ScratchExecRequest): Promise<ScratchExecResult>;
    getHelperCommand(subcommand: HelperSubcommand): Promise<HelperCommand>;
}

export interface FileStat {
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    readonly mtimeMs?: number;
    readonly size?: number;
}

export interface HostFs {
    readonly tempDir: string;
    readTextFile(path: string): Promise<string>;
    /**
     * Reads several text files in one host call. Entries are `null` when the file
     * does not exist; any other failure rejects the whole call.
     */
    readTextFiles(paths: readonly string[]): Promise<(string | null)[]>;
    readBinaryFile(path: string): Promise<Uint8Array>;
    writeTextFile(path: string, content: string): Promise<void>;
    writeBinaryFile(path: string, content: Uint8Array): Promise<void>;
    mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
    stat(path: string): Promise<FileStat>;
    lstat(path: string): Promise<FileStat>;
    readdir(path: string): Promise<string[]>;
    exists(path: string): Promise<boolean>;
    existsSync?(path: string): boolean;
    realpath(path: string): Promise<string>;
    realpathSync?(path: string): string;
    mkdtemp(prefix: string): Promise<string>;
    rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
    unlink(path: string): Promise<void>;
}

export interface WatchEvent {
    readonly path: string;
    readonly type: 'create' | 'update' | 'delete';
}

export interface WatcherSubscription {
    unsubscribe(): Promise<void>;
}

export interface WatchOptions {
    readonly ignore?: readonly string[];
    readonly backend?: string;
}

export interface HostWatcher {
    watch(
        dirPath: string,
        callback: (err: Error | null, events: WatchEvent[]) => void,
        options?: WatchOptions,
    ): Promise<WatcherSubscription>;
}

export type HostPlatform = 'linux' | 'darwin' | 'win32';

export interface FuzzyFileMatch {
    readonly path: string;
    readonly relPath: string;
    readonly score: number;
}

export interface SystemUpdateInfo {
    readonly currentVersion: string;
    readonly latestVersion: string;
    readonly releaseAsset?: string;
    readonly canSelfUpdate: boolean;
    readonly updateAvailable: boolean;
    readonly prerelease?: boolean;
    readonly releaseUrl?: string;
    readonly releaseNotes?: string;
    readonly publishedAt?: string;
}

export interface SystemCheckUpdateOptions {
    readonly force?: boolean;
    readonly prerelease?: boolean;
}

export interface SystemApplyUpdateResult {
    readonly previousVersion: string;
    readonly updatedVersion: string;
    readonly binaryPath: string;
    readonly restarting: boolean;
}

export const ALLOWED_FORGE_RPC_METHODS = [
    'detect',
    'statuses',
    'upload',
    'prepareStack',
    'syncStack',
    'listComments',
    'replyComment',
    'resolveComment',
    'getFileContent',
] as const;

export type ForgeRpcMethod = (typeof ALLOWED_FORGE_RPC_METHODS)[number];

export const ALLOWED_FORGE_RPC_METHOD_SET: ReadonlySet<string> = new Set(ALLOWED_FORGE_RPC_METHODS);

export interface HostForgeRequestOptions {
    readonly timeout?: number;
    readonly signal?: AbortSignal;
}

export interface HostForgeClient {
    request(
        command: string,
        method: ForgeRpcMethod,
        params: Record<string, unknown>,
        options?: HostForgeRequestOptions,
    ): Promise<unknown>;
    dispose?(): void | Promise<void>;
}

export interface HostSystem {
    readonly process: HostProcess;
    readonly fs: HostFs;
    readonly watcher: HostWatcher;
    readonly forge?: HostForgeClient;
    readonly platform: HostPlatform;
    addAllowedRoot?(path: string): Promise<void>;
    deleteWorkspace?(repoRoot: string, workspaceName: string): Promise<void>;
    checkUpdate?(options?: SystemCheckUpdateOptions): Promise<SystemUpdateInfo>;
    applyUpdate?(options?: { prerelease?: boolean }): Promise<SystemApplyUpdateResult>;
}
