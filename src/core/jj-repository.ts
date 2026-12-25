/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'pathe';
import { DebouncingQueue } from '../utils/debouncing-queue';
import type { LoggerChannel } from '../utils/output-channel';
import { ChangeDetectionManager } from './change-detection-manager';
import type { CodeForgeRegistry } from './code-forge-registry';
import { CodeForgeService, MANUAL_REFRESH_REASON } from './code-forge-service';
import { AsyncEventEmitter, type Disposable } from './host/events';
import type { HostEnvironment } from './host/host-environment';
import type { JjProcessTracker } from './jj-process-tracker';
import { JjService } from './jj-service';
import type { Uri } from './uri-utils';

interface RefreshPayload {
    forceSnapshot: boolean;
    reasons: Set<string>;
    skipIfOpUnchanged: boolean;
}

function sameSortedList(a: readonly string[], b: readonly string[] | undefined): boolean {
    if (!b || a.length !== b.length) {
        return false;
    }
    return a.every((value, index) => value === b[index]);
}

export class JjRepository implements Disposable {
    private readonly _jj: JjService;
    private readonly _watcher: ChangeDetectionManager;
    private readonly _codeForge: CodeForgeService;
    private readonly _onDidStatusChange = new AsyncEventEmitter<{ reason: string }>();
    private readonly _refreshQueue: DebouncingQueue<RefreshPayload>;
    /** Operation heads observed at the end of the last refresh; undefined until the first refresh. */
    private _lastOpHeads: string[] | undefined;

    readonly onDidStatusChange = this._onDidStatusChange.event;

    constructor(
        public readonly rootUri: Uri,
        public readonly storePath: string,
        registry: CodeForgeRegistry,
        outputChannel: LoggerChannel,
        public readonly host: HostEnvironment,
        binaryPath?: string,
        processTracker?: JjProcessTracker,
    ) {
        this._jj = new JjService(rootUri.fsPath, outputChannel, {
            binaryPath,
            getConfig: (key, defaultValue) => host.config.get(key, defaultValue),
            processTracker,
            system: host.system,
        });
        this._codeForge = new CodeForgeService(rootUri.fsPath, this._jj, registry, host, outputChannel);

        this._refreshQueue = new DebouncingQueue<RefreshPayload>(
            async (options) => {
                const reasonsSet = options?.reasons ?? new Set<string>();
                const reason = Array.from(reasonsSet).join(', ') || 'unknown';
                const start = performance.now();

                this._isValid = undefined;
                try {
                    if (options?.forceSnapshot) {
                        await this._jj.snapshotWorkingCopy();
                    }

                    // Only invalidate caches when the operation log actually advanced
                    // (snapshot recorded edits, or an external jj command ran). This keeps
                    // warmed diff caches alive across no-op refreshes such as startup,
                    // window focus, and spurious watcher events.
                    const hadPreviousOpHeads = this._lastOpHeads !== undefined;
                    const heads = await this._jj.getOperationHeads().catch(() => undefined);
                    const changed = heads === undefined || !sameSortedList(heads, this._lastOpHeads);
                    this._lastOpHeads = heads;
                    const isManualRefresh = reasonsSet.has(MANUAL_REFRESH_REASON);
                    if (changed) {
                        await this._jj.clearCache({ includeConfig: isManualRefresh });
                        await this._jj.getRepoRoot(); // Warm the cache
                    } else if (isManualRefresh) {
                        this._jj.clearConfigCache();
                    }

                    const shouldSkipStatusEvent = Boolean(options?.skipIfOpUnchanged && hadPreviousOpHeads && !changed);

                    const duration = performance.now() - start;
                    outputChannel.info?.(
                        `[timing] [Snapshot] refresh took ${duration.toFixed(0)}ms (reason: ${reason}, ops ${changed ? 'changed' : 'unchanged'}${shouldSkipStatusEvent ? ', skipped status event' : ''})`,
                    );

                    if (!this._disposed && !shouldSkipStatusEvent) {
                        await this._onDidStatusChange.fire({ reason });
                    }
                } catch (err) {
                    if (!this._disposed) {
                        throw err;
                    }
                }
            },
            {
                getDebounceMillis: () => host.config.get<number>('refreshDebounceMillis', 100) ?? 100,
                getMaxMultiplier: () => host.config.get<number>('refreshDebounceMaxMultiplier', 4) ?? 4,
                mergePayloads: (prev, next) => ({
                    forceSnapshot: prev.forceSnapshot || next.forceSnapshot,
                    reasons: new Set([...prev.reasons, ...next.reasons]),
                    skipIfOpUnchanged: Boolean(prev.skipIfOpUnchanged && next.skipIfOpUnchanged),
                }),
                logger: outputChannel,
            },
        );

        this._watcher = new ChangeDetectionManager(
            rootUri.fsPath,
            this._jj,
            outputChannel,
            async (options) => {
                const payload: RefreshPayload = {
                    forceSnapshot: !!options?.forceSnapshot,
                    reasons: options?.reason ? new Set([options.reason]) : new Set(),
                    skipIfOpUnchanged: !!options?.skipIfOpUnchanged,
                };
                try {
                    await this._refreshQueue.push(payload);
                } catch {
                    // Background change detection refreshes log errors via the queue logger.
                }
            },
            host,
        );
    }

    get activeRefresh(): Promise<void> | undefined {
        return this._refreshQueue.currentRun;
    }

    get jj(): JjService {
        return this._jj;
    }

    get codeForge(): CodeForgeService {
        return this._codeForge;
    }

    get watcher(): ChangeDetectionManager {
        return this._watcher;
    }

    private _disposed = false;
    private _disposePromise: Promise<void> | undefined;
    private _isValid: boolean | undefined;
    async isValid(options?: { force?: boolean }): Promise<boolean> {
        if (!options?.force && this._isValid !== undefined) {
            return this._isValid;
        }
        const hostFs = this.host.system?.fs;
        if (!hostFs) {
            this._isValid = false;
            return false;
        }
        this._isValid = await hostFs.exists(path.join(this.rootUri.fsPath, '.jj', 'working_copy', 'type'));
        return this._isValid;
    }

    async refresh(
        options: { forceSnapshot?: boolean; reason?: string; skipIfOpUnchanged?: boolean } = {},
    ): Promise<void> {
        if (this._disposed) {
            return;
        }
        const payload: RefreshPayload = {
            forceSnapshot: !!options.forceSnapshot,
            reasons: options.reason ? new Set([options.reason]) : new Set(),
            skipIfOpUnchanged: !!options.skipIfOpUnchanged,
        };
        this._refreshQueue.push(payload);
        return this._refreshQueue.flush();
    }

    async awaitWatchersReady(): Promise<void> {
        await this._watcher.awaitWatchersReady();
    }

    async dispose(): Promise<void> {
        if (this._disposePromise) {
            return this._disposePromise;
        }
        this._disposed = true;
        this._disposePromise = (async () => {
            this._refreshQueue.dispose();
            this._codeForge.dispose();
            await this._watcher.dispose();
            this._onDidStatusChange.dispose();

            const activeRun = this._refreshQueue.currentRun;
            if (activeRun) {
                try {
                    await activeRun;
                } catch {
                    // Ignore any error during dispose
                }
            }
            await this._jj.dispose();
        })();
        return this._disposePromise;
    }
}
