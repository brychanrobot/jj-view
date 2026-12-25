/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BackendType } from '@parcel/watcher';
import { toError } from '../utils/error-utils';
import type { LoggerChannel } from '../utils/output-channel';
import { DirectoryWatcher } from './directory-watcher';
import type { HostDisposable, HostEnvironment } from './host/host-environment';
import type { HostPlatform } from './host/host-system';
import type { JjService } from './jj-service';
import {
    isWindowsPlatform,
    normalizeRepoSeparators,
    pathBasename,
    pathIsAbsolute,
    pathJoin,
    pathRelative,
    toFsComparisonKey,
} from './path-utils';
import { Poller } from './poller';
import { isInsideRelativePath, resolvePathAgainstRealRootAsync, type Uri } from './uri-utils';

/**
 * Returns true when `relativePath` is an ignore configuration file whose edits
 * can alter tracked/ignored file decorations even without changing status entries.
 */
export function isIgnoreConfigFile(relativePath: string, platform?: HostPlatform | string): boolean {
    const baseName = pathBasename(relativePath, platform).toLowerCase();
    if (baseName === '.gitignore' || baseName === '.jjignore') {
        return true;
    }
    const normalized = normalizeRepoSeparators(relativePath, platform)
        .replace(/^(?:\.\/|\/)+/, '')
        .toLowerCase();
    return normalized === '.git/info/exclude';
}

export class ChangeDetectionManager implements HostDisposable {
    private _disposed = false;
    private disposables: HostDisposable[] = [];

    private _workingCopyWatcher: DirectoryWatcher | undefined;
    private _opHeadsWatcher: DirectoryWatcher | undefined;
    private _lifecyclePromise: Promise<void> = Promise.resolve();
    private _poller: Poller;
    private _fileWatcherMode: 'polling' | 'watch' = 'polling';
    private _isActive = true;
    private lastExternalOpTime = 0;
    private _lastActiveRefreshTime = 0;
    private _deferredRefreshTimeout: NodeJS.Timeout | undefined;
    private _watchersWarmedUp = false;

    /** Throttle interval in milliseconds to prevent excessive repository snapshots on rapid window active events. */
    public static readonly ACTIVE_REFRESH_THROTTLE_MS = 10000;
    public static readonly FOCUS_REFRESH_THROTTLE_MS = ChangeDetectionManager.ACTIVE_REFRESH_THROTTLE_MS;

    private async _runLifecycleTask(task: () => Promise<void>): Promise<void> {
        this._lifecyclePromise = this._lifecyclePromise
            .catch(() => {})
            .then(async () => {
                await task();
            });
        return this._lifecyclePromise;
    }

    private get hasActiveOrRecentWrites(): boolean {
        return (
            this.jj.hasActiveWriteOps ||
            Date.now() - this.jj.lastWriteTime < 500 ||
            Date.now() - this.lastExternalOpTime < 500
        );
    }

    private _pendingForceSnapshot = false;
    private _pendingSkipIfOpUnchanged = true;

    private _armDeferredRefreshTimer() {
        if (this._deferredRefreshTimeout) {
            return;
        }
        this._deferredRefreshTimeout = setTimeout(() => {
            this._deferredRefreshTimeout = undefined;
            if (this._disposed) {
                return;
            }
            const writes = this.hasActiveOrRecentWrites;
            if (writes) {
                this._armDeferredRefreshTimer();
            } else {
                this.lastExternalOpTime = Date.now();
                const force = this._pendingForceSnapshot;
                const skipIfOpUnchanged = this._pendingSkipIfOpUnchanged;
                this._pendingForceSnapshot = false;
                this._pendingSkipIfOpUnchanged = true;
                this.triggerRefresh({
                    forceSnapshot: force,
                    reason: 'deferred watcher event',
                    ...(skipIfOpUnchanged ? { skipIfOpUnchanged: true } : {}),
                });
            }
        }, 500);
    }

    private _scheduleDeferredRefresh(forceSnapshot = false, skipIfOpUnchanged = false) {
        this._pendingForceSnapshot = this._pendingForceSnapshot || forceSnapshot;
        this._pendingSkipIfOpUnchanged = this._pendingSkipIfOpUnchanged && skipIfOpUnchanged;
        this._armDeferredRefreshTimer();
    }

    constructor(
        private workspaceRoot: string,
        private jj: JjService,
        private outputChannel: LoggerChannel,
        private triggerRefresh: (event: {
            forceSnapshot: boolean;
            reason: string;
            skipIfOpUnchanged?: boolean;
        }) => Promise<void>,
        private readonly host: HostEnvironment,
        private readonly watcherBackend?: BackendType,
    ) {
        // Initialize poller with 5 second interval
        this._poller = new Poller(5000, async () => {
            // Skip if a write operation is in progress or just finished
            if (!this.hasActiveOrRecentWrites) {
                await this.triggerRefresh({ forceSnapshot: true, reason: 'poll', skipIfOpUnchanged: true });
            }
        });

        // 1. Watch for editor saves (catches user edits in host)
        if (this.host.documents.onDidSaveDocument) {
            this.disposables.push(
                this.host.documents.onDidSaveDocument((uri) => {
                    this._handleDocumentSave(uri);
                }),
            );
        }

        // 2. Poll for external changes or start main watcher
        // Listen for window state changes to pause/resume polling if in polling mode
        this._isActive = this.host.ui.isActive ?? this.host.ui.isFocused ?? true;
        const activeChangeEvent = this.host.ui.onDidChangeActive ?? this.host.ui.onDidChangeFocus;
        if (activeChangeEvent) {
            this.disposables.push(
                activeChangeEvent((active) => {
                    this.onWindowStateChange(active);
                }),
            );
        }

        // Listen for configuration changes
        if (this.host.config.onDidChangeConfiguration) {
            this.disposables.push(
                this.host.config.onDidChangeConfiguration(async (e) => {
                    if (e.affectsConfiguration('jj-view.fileWatcherMode')) {
                        await this.updateFileWatcherMode();
                    }
                }),
            );
        }

        // Initialize watchers synchronously
        this._lifecyclePromise = Promise.all([this.startOpHeadsWatcher(), this.updateFileWatcherModeInternal()])
            .then(() => {})
            .catch((err) => {
                this.outputChannel.error(`[ChangeDetectionManager] Error during initialization: ${err}`);
            });
    }

    private _handleDocumentSave(uri: Uri): void {
        if (this._disposed || uri.scheme !== 'file') {
            return;
        }
        const platform = this.host.system?.platform;
        const cmpRoot = toFsComparisonKey(this.workspaceRoot, platform);
        const cmpPath = toFsComparisonKey(uri.fsPath, platform);
        const lexicalRelative = pathRelative(cmpRoot, cmpPath, platform);
        if (isInsideRelativePath(lexicalRelative, platform)) {
            this._triggerSaveRefreshForRelativePath(lexicalRelative, platform);
            return;
        }
        void this._resolveSymlinkedSaveAndRefresh(uri.fsPath, platform);
    }

    private async _resolveSymlinkedSaveAndRefresh(fsPath: string, platform?: HostPlatform | string): Promise<void> {
        if (this._disposed || !this.host.system?.fs) {
            return;
        }
        try {
            const workspaceReal = await this.jj.getWorkspaceReal();
            if (this._disposed) {
                return;
            }
            const resolution = await resolvePathAgainstRealRootAsync(
                fsPath,
                workspaceReal,
                this.host.system.fs,
                platform,
            );
            if (this._disposed || !resolution?.inside) {
                return;
            }
            this._triggerSaveRefreshForRelativePath(resolution.relativePath, platform);
        } catch {
            // Ignore unresolvable external paths.
        }
    }

    private _triggerSaveRefreshForRelativePath(relative: string, platform?: HostPlatform | string): void {
        const normalizedRel = normalizeRepoSeparators(relative, platform).replace(/^\/+/, '');
        const cmpRel =
            isWindowsPlatform(platform) || platform === 'darwin' ? normalizedRel.toLowerCase() : normalizedRel;
        if (cmpRel === '.jj' || cmpRel.startsWith('.jj/') || cmpRel.includes('/.jj/')) {
            return;
        }
        const payload = isIgnoreConfigFile(normalizedRel, platform)
            ? { forceSnapshot: true, reason: 'ignore file saved' }
            : { forceSnapshot: true, reason: 'file saved', skipIfOpUnchanged: true };
        void this.triggerRefresh(payload)?.catch((err: unknown) => {
            this.outputChannel.error?.(`[ChangeDetectionManager] Save refresh failed: ${err}`);
        });
    }

    public async awaitWatchersReady(): Promise<void> {
        await this._lifecyclePromise.catch(() => {});
        if (this._fileWatcherMode === 'watch' && !this._watchersWarmedUp) {
            // Give the OS/file system a brief moment to fully register and warm up the new watches
            await new Promise((resolve) => setTimeout(resolve, 50));
            this._watchersWarmedUp = true;
        }
    }

    private async updateFileWatcherMode() {
        return this._runLifecycleTask(async () => {
            await this.updateFileWatcherModeInternal();
        });
    }

    private async updateFileWatcherModeInternal() {
        if (this._disposed) {
            return;
        }
        const mode = this.host.config.get<'polling' | 'watch'>('fileWatcherMode', 'polling') ?? 'polling';
        this.outputChannel.debug(`[ChangeDetectionManager] File watcher mode: ${mode}`);

        const modeChanged = this._fileWatcherMode !== mode;
        this._fileWatcherMode = mode;

        if (modeChanged) {
            await this.stopWorkingCopyWatchingInternal();
            await this.startWorkingCopyWatchingInternal();
        }

        // Always ensure polling state is correct
        this.updatePollingState();
    }

    private onWindowStateChange(active: boolean): void {
        if (this._disposed) {
            return;
        }
        this._isActive = active;
        this.updatePollingState();

        if (!active) {
            return;
        }

        const now = Date.now();
        if (now - this._lastActiveRefreshTime <= ChangeDetectionManager.ACTIVE_REFRESH_THROTTLE_MS) {
            return;
        }

        if (this.hasActiveOrRecentWrites) {
            this._scheduleDeferredRefresh(true);
            return;
        }

        this._lastActiveRefreshTime = now;
        this.triggerRefresh({ forceSnapshot: true, reason: 'active refresh' }).catch((err: unknown) => {
            this.outputChannel.error?.(`[ChangeDetectionManager] Active refresh failed: ${err}`);
        });
    }

    /**
     * Reconciles the polling state based on current mode, active state, and disposal status.
     * Starts or stops the poller accordingly.
     */
    private updatePollingState(): void {
        // If not in polling mode, or not active, or disposed -> Stop
        if (this._fileWatcherMode !== 'polling' || !this._isActive || this._disposed) {
            this._poller.stop();
            return;
        }

        // We are in polling mode and active.
        this._poller.start();
    }

    private async startOpHeadsWatcher() {
        if (this._disposed) {
            return;
        }
        if (this._opHeadsWatcher) {
            return;
        }

        let retries = 0;
        const maxRetries = 25; // 5 seconds total (25 * 200ms)
        let lastErr: unknown;

        while (retries < maxRetries && !this._disposed) {
            try {
                await this.jj.getRepoRoot();

                // Handle non-default workspaces where .jj/repo might be a file containing a path
                const repoStorePath = await this.jj.getRepoStorePath();
                if (this._disposed) {
                    return;
                }

                const platform = this.host.system?.platform;
                const opHeadsPath = pathJoin([repoStorePath, 'op_heads'], platform);

                // Final check that the directory exists and we have a real path
                const hostFs = this.host.system?.fs;
                const hasOpHeadsSubdir = hostFs
                    ? await hostFs.exists(pathJoin([opHeadsPath, 'heads'], platform))
                    : true;
                const watchTargetPath = hasOpHeadsSubdir
                    ? opHeadsPath
                    : pathJoin([this.workspaceRoot, '.jj', 'working_copy'], platform);
                const realWatchPath = hostFs ? await hostFs.realpath(watchTargetPath) : watchTargetPath;
                const checkoutFilePath = pathJoin([realWatchPath, 'checkout'], platform);
                let lastCheckoutHex = '';
                if (!hasOpHeadsSubdir && hostFs) {
                    try {
                        const initialBytes = await hostFs.readBinaryFile(checkoutFilePath);
                        lastCheckoutHex = Buffer.from(initialBytes).toString('hex');
                    } catch {
                        // Ignore missing initial checkout file
                    }
                }

                if (this._disposed) {
                    return;
                }

                const handleOpHeadChange = () => {
                    const writes = this.hasActiveOrRecentWrites;
                    if (writes) {
                        this._scheduleDeferredRefresh(false, true);
                        return;
                    }
                    this.lastExternalOpTime = Date.now();
                    this.triggerRefresh({ forceSnapshot: false, reason: 'jj operation', skipIfOpUnchanged: true });
                };

                this._opHeadsWatcher = new DirectoryWatcher(
                    realWatchPath,
                    (events) => {
                        if (!hasOpHeadsSubdir) {
                            const touchesCheckout = events.some((e) => pathBasename(e.path, platform) === 'checkout');
                            if (!touchesCheckout) {
                                return;
                            }
                            if (hostFs) {
                                void hostFs
                                    .readBinaryFile(checkoutFilePath)
                                    .then((bytes) => {
                                        const hex = Buffer.from(bytes).toString('hex');
                                        if (hex === lastCheckoutHex) {
                                            return;
                                        }
                                        lastCheckoutHex = hex;
                                        handleOpHeadChange();
                                    })
                                    .catch(() => {
                                        handleOpHeadChange();
                                    });
                                return;
                            }
                        }
                        handleOpHeadChange();
                    },
                    this.outputChannel,
                    {
                        name: 'OpHeads Watcher',
                        backend: this.watcherBackend,
                        host: this.host,
                        onReconnect: () => {
                            if (this._disposed) {
                                return;
                            }
                            const writes = this.hasActiveOrRecentWrites;
                            if (writes) {
                                this._scheduleDeferredRefresh();
                                return;
                            }
                            this.triggerRefresh({ forceSnapshot: false, reason: 'op_heads watcher reconnected' });
                        },
                        onPermanentFailure: (err) => {
                            this.outputChannel.error(
                                '[ChangeDetectionManager] OpHeads watcher permanently failed',
                                toError(err),
                            );
                            void this._opHeadsWatcher?.stop().catch(() => {});
                            this._opHeadsWatcher = undefined;
                        },
                    },
                );
                await this._opHeadsWatcher.start();
                return; // Success
            } catch (err) {
                if (this._disposed) {
                    return;
                }
                this.outputChannel.error(
                    `[Error] [ChangeDetectionManager] startOpHeadsWatcher retry ${retries} failed for path ${this.workspaceRoot}: ${err instanceof Error ? err.stack : err}`,
                );
                lastErr = err;
                retries++;
                if (retries < maxRetries && !this._disposed) {
                    await new Promise((resolve) => setTimeout(resolve, 200));
                }
            }
        }

        if (!this._disposed) {
            this.outputChannel.error(`Failed to setup op_heads watcher after ${maxRetries} retries: ${lastErr}`);
        }
    }

    private async startWorkingCopyWatchingInternal() {
        if (this._disposed) {
            return;
        }
        if (this._fileWatcherMode === 'watch') {
            await this.startWorkingCopyWatcherInternal().catch((err) => {
                this.outputChannel.error(`Failed to start working copy watcher: ${err}`);
                this.outputChannel.info('Falling back to polling mode.');
                void this._workingCopyWatcher?.stop().catch(() => {});
                this._workingCopyWatcher = undefined;
                this._fileWatcherMode = 'polling';
                this.updatePollingState();
            });
        } else {
            this.updatePollingState();
        }
    }

    private async stopWorkingCopyWatchingInternal() {
        // Also stop polling if it was active
        this._poller.stop();

        if (this._workingCopyWatcher) {
            await this._workingCopyWatcher.stop();
            this._workingCopyWatcher = undefined;
        }
    }

    private async startWorkingCopyWatcherInternal() {
        if (this._disposed) {
            return;
        }
        if (this._workingCopyWatcher) {
            return;
        }

        const [gitIgnores, gitModules, workspaceRoots] = await Promise.all([
            this.getGitIgnorePatterns(),
            this.getGitModulesPatterns(),
            this.getSecondaryWorkspacePatterns(),
        ]);
        if (this._disposed || this._fileWatcherMode !== 'watch') {
            return;
        }

        const ignore = ['.git', '.jj', '.vscode-test', 'node_modules', ...gitIgnores, ...gitModules, ...workspaceRoots];
        this.outputChannel.debug(`[ChangeDetectionManager] Watcher ignore list: ${JSON.stringify(ignore)}`);

        const citcModifiedPath = pathJoin([this.workspaceRoot, '.citc', 'modified'], this.host.system?.platform);
        const hasCitcModified = this.host.system?.fs ? await this.host.system.fs.exists(citcModifiedPath) : false;
        if (this._disposed || this._fileWatcherMode !== 'watch') {
            return;
        }
        const watchRoot = hasCitcModified ? citcModifiedPath : this.workspaceRoot;

        this._workingCopyWatcher = new DirectoryWatcher(
            watchRoot,
            () => {
                const writes = this.hasActiveOrRecentWrites;
                if (writes) {
                    this._scheduleDeferredRefresh(true, true);
                    return;
                }
                this.triggerRefresh({ forceSnapshot: true, reason: 'file watcher event', skipIfOpUnchanged: true });
            },
            this.outputChannel,
            {
                name: 'Working Copy Watcher',
                backend: this.watcherBackend,
                host: this.host,
                onReconnect: () => {
                    if (this._disposed) {
                        return;
                    }
                    const writes = this.hasActiveOrRecentWrites;
                    if (writes) {
                        this._scheduleDeferredRefresh(true);
                        return;
                    }
                    this.triggerRefresh({ forceSnapshot: true, reason: 'file watcher reconnected' });
                },
                onPermanentFailure: (err) => {
                    this.outputChannel.error(
                        '[ChangeDetectionManager] Working copy watcher permanently failed',
                        toError(err),
                    );
                    this.outputChannel.info('Falling back to polling mode.');
                    this._fileWatcherMode = 'polling';
                    void this._workingCopyWatcher?.stop().catch(() => {});
                    this._workingCopyWatcher = undefined;
                    this.updatePollingState();
                },
            },
        );

        this.outputChannel.info(
            `[ChangeDetectionManager] Starting Working Copy Watcher on ${this.workspaceRoot} with backend: ${this.watcherBackend}`,
        );

        await this._workingCopyWatcher.start(ignore);
    }

    private async getSecondaryWorkspacePatterns(): Promise<string[]> {
        try {
            const hostFs = this.host.system?.fs;
            const workspaceList = await this.jj.getWorkspaces();
            this.outputChannel.info(`[ChangeDetectionManager] Workspaces retrieved: ${JSON.stringify(workspaceList)}`);
            const patterns: string[] = [];
            const rootReal = hostFs
                ? await hostFs.realpath(this.workspaceRoot).catch(() => this.workspaceRoot)
                : this.workspaceRoot;

            for (const ws of workspaceList) {
                if (!ws.path) {
                    continue;
                }
                const wsReal = hostFs ? await hostFs.realpath(ws.path).catch(() => ws.path) : ws.path;
                if (wsReal !== rootReal) {
                    const platform = this.host.system?.platform;
                    const relative = pathRelative(rootReal, wsReal, platform);
                    if (relative && !relative.startsWith('..') && !pathIsAbsolute(relative, platform)) {
                        patterns.push(relative);
                    }
                }
            }
            return patterns;
        } catch (err) {
            this.outputChannel.error(`[ChangeDetectionManager] getSecondaryWorkspacePatterns error: ${err}`);
            return [];
        }
    }

    private async getGitIgnorePatterns(): Promise<string[]> {
        try {
            const hostFs = this.host.system?.fs;
            if (!hostFs) {
                return [];
            }
            const gitIgnorePath = pathJoin([this.workspaceRoot, '.gitignore'], this.host.system?.platform);
            const data = await hostFs.readTextFile(gitIgnorePath);
            return data
                .split('\n')
                .map((line) => line.trim())
                .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('!'))
                .map((line) => {
                    // Strip leading/trailing slashes and wildcards to pass as literals.
                    // PARCEL-WATCHER BEHAVIOR:
                    // 1. Literal paths (e.g. 'out') prune all descendants recursively.
                    // 2. Glob patterns (e.g. 'out*') do NOT prune descendants recursively.
                    //
                    // By stripping wildcards we ensure directory contents are ignored, which is the common case
                    // for gitignore patterns like /out/. The caveat is that we lose true wildcard matching
                    // (e.g. /out*/ will only match a directory named exactly 'out').
                    return line.replace(/^[/*?]+|[/*?]+$/g, '');
                })
                .filter((pattern) => pattern.length > 0);
        } catch {
            return [];
        }
    }

    private async getGitModulesPatterns(): Promise<string[]> {
        try {
            const hostFs = this.host.system?.fs;
            if (!hostFs) {
                return [];
            }
            const gitModulesPath = pathJoin([this.workspaceRoot, '.gitmodules'], this.host.system?.platform);
            const data = await hostFs.readTextFile(gitModulesPath);
            const paths: string[] = [];

            const lines = data.split('\n');
            for (const line of lines) {
                const match = line.match(/^\s*path\s*=\s*(.+)$/);
                if (match) {
                    paths.push(match[1].trim());
                }
            }
            return paths;
        } catch {
            return [];
        }
    }

    async dispose(): Promise<void> {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        this._pendingForceSnapshot = false;
        this._pendingSkipIfOpUnchanged = true;

        this.disposables.forEach((d) => {
            d.dispose();
        });
        this.disposables = [];

        if (this._deferredRefreshTimeout) {
            clearTimeout(this._deferredRefreshTimeout);
            this._deferredRefreshTimeout = undefined;
        }

        // Run the teardown in the lifecycle queue to serialize after active watcher transitions
        await this._runLifecycleTask(async () => {
            this._poller.stop();

            if (this._workingCopyWatcher) {
                await this._workingCopyWatcher.dispose();
                this._workingCopyWatcher = undefined;
            }

            this._poller.dispose();

            if (this._opHeadsWatcher) {
                await this._opHeadsWatcher.dispose();
                this._opHeadsWatcher = undefined;
            }
        });
    }
}
