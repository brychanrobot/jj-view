/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorMessage, toError } from '../../utils/error-utils';
import { isRootCommit } from '../../utils/jj-utils';
import type { LoggerChannel } from '../../utils/output-channel';
import { extractUriFromArgs } from '../commands/command-utils';
import type { JjRepository } from '../jj-repository';
import type { JjRepositoryManager } from '../jj-repository-manager';
import { JjService } from '../jj-service';
import { t } from '../l10n';
import { pathJoin } from '../path-utils';
import { findRepositoryForSquashMsgUri } from '../squash-storage';
import { parseCommitDetailsUri, Uri } from '../uri-utils';
import type { HostEnvironment, HostNavigation, HostUi } from './host-environment';

export interface PromptRevisionOptions {
    placeHolder?: string;
    revisionQuery?: string;
    emptyPrompt?: string;
    repoRoot?: Uri;
    nav?: HostNavigation;
    log?: LoggerChannel;
    throwOnError?: boolean;
    onActiveRevisionChange?: (revision: string | undefined) => void;
}

export interface QuickPickHighlightOptions {
    repoRoot?: Uri;
    nav?: HostNavigation;
    onActiveRevisionChange?: (revision: string | undefined) => void;
    getItemRevision?: (item: { label: string; value?: unknown; changeId?: string; detail?: string }) => string;
}

export function createQuickPickHighlightTracker<
    T extends { label: string; value?: unknown; changeId?: string; detail?: string },
>(options?: QuickPickHighlightOptions) {
    const notifyHighlight = (rev: string | undefined) => {
        if (options?.repoRoot && options?.nav?.highlightCommit) {
            options.nav.highlightCommit(options.repoRoot, rev);
        }
        options?.onActiveRevisionChange?.(rev);
    };

    let currentActiveItems: readonly T[] = [];
    let currentValue = '';
    let lastNotifiedRev: string | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const cancelFallbackTimer = () => {
        if (fallbackTimer !== undefined) {
            clearTimeout(fallbackTimer);
            fallbackTimer = undefined;
        }
    };

    const emitHighlight = (targetRev: string | undefined) => {
        if (targetRev !== lastNotifiedRev) {
            lastNotifiedRev = targetRev;
            notifyHighlight(targetRev);
        }
    };

    const scheduleFallback = () => {
        cancelFallbackTimer();
        fallbackTimer = setTimeout(() => {
            fallbackTimer = undefined;
            if (currentActiveItems.length === 0) {
                const trimmed = currentValue.trim();
                emitHighlight(trimmed.length > 0 ? trimmed : undefined);
            }
        }, 50);
    };

    const onDidChangeActive = (activeItems: readonly T[]) => {
        currentActiveItems = activeItems;
        if (currentActiveItems.length > 0) {
            cancelFallbackTimer();
            const active = currentActiveItems[0];
            const rev = options?.getItemRevision
                ? options.getItemRevision(active)
                : (active.changeId ??
                  (active.value !== undefined ? String(active.value) : (active.detail ?? active.label)));
            emitHighlight(rev);
        } else {
            scheduleFallback();
        }
    };

    const onDidChangeValue = (value: string) => {
        currentValue = value;
        if (currentActiveItems.length === 0) {
            scheduleFallback();
        }
    };

    const cleanup = () => {
        cancelFallbackTimer();
        notifyHighlight(undefined);
    };

    return {
        onDidChangeActive,
        onDidChangeValue,
        cleanup,
    };
}

/**
 * Prompts user for a revision with autocomplete from jj log.
 * Falls back to text input if log fails or produces no entries.
 */
export async function promptForRevision(
    ui: HostUi,
    jj: JjService,
    options?: PromptRevisionOptions,
): Promise<string | undefined> {
    const placeHolder = options?.placeHolder ?? t('Select target revision');
    const emptyPrompt = options?.emptyPrompt ?? t('Enter revision');
    const query = options?.revisionQuery ?? 'visible()';

    try {
        const entries = await jj.getLog({
            revision: query,
            omitChanges: true,
        });

        const items = entries.map((entry) => {
            const baseShortId = entry.change_id.split('/')[0].substring(0, 8);
            const slashIndex = entry.change_id.indexOf('/');
            const offsetSuffix =
                slashIndex !== -1
                    ? entry.change_id.substring(slashIndex)
                    : (entry.is_divergent || entry.is_hidden) && entry.change_id_offset !== undefined
                      ? `/${entry.change_id_offset}`
                      : '';
            const shortId = `${baseShortId}${offsetSuffix}`;
            const desc = isRootCommit(entry) ? 'root()' : entry.description || t('(no description set)');
            const shortDesc = desc.split('\n')[0].substring(0, 50);

            let bookmarkStr = '';
            if (entry.bookmarks && entry.bookmarks.length > 0) {
                bookmarkStr = ` (${entry.bookmarks.map((b) => b.name).join(', ')})`;
            }

            return {
                label: `${shortId}${bookmarkStr}`,
                description: shortDesc,
                value: entry.change_id,
            };
        });

        if (items.length === 0) {
            return await ui.showInputBox({
                prompt: t('{0} (no matching revisions)', emptyPrompt),
                placeHolder: t('e.g. main, @-'),
            });
        }

        const tracker = createQuickPickHighlightTracker<(typeof items)[number]>(options);

        try {
            const selected = await ui.showQuickPick(items, {
                placeHolder,
                matchOnDescription: true,
                acceptCustomValue: true,
                onDidChangeActive: tracker.onDidChangeActive,
                onDidChangeValue: tracker.onDidChangeValue,
            });

            if (!selected) {
                return undefined;
            }

            const item = selected as { customValue?: string; value?: unknown; label?: string };
            return item.customValue ?? (item.value !== undefined ? String(item.value) : item.label);
        } finally {
            tracker.cleanup();
        }
    } catch (error: unknown) {
        if (options?.throwOnError) {
            throw error;
        }
        (options?.log ?? jj.logger).warn(
            `[promptForRevision] Failed to load revisions for revset "${query}": ${getErrorMessage(error)}`,
        );
        return await ui.showInputBox({
            prompt: emptyPrompt,
            placeHolder: t('e.g. main, @-'),
        });
    }
}

/**
 * Prompts the user to select an existing item or enter a new name (e.g. for bookmark creation).
 */
export async function promptSelectOrCreate(
    ui: HostUi,
    options: {
        placeHolder?: string;
        items: { label: string; description?: string }[];
    },
): Promise<string | undefined> {
    const selected = await ui.showQuickPick(options.items, {
        placeHolder: options.placeHolder,
        matchOnDescription: true,
        acceptCustomValue: true,
    });
    const item = selected as { customValue?: string; value?: unknown; label?: string } | undefined;
    return item?.customValue ?? (item?.value !== undefined ? String(item.value) : item?.label);
}

/**
 * Displays a formatted JJ error message to the user, checks for Git index lock errors,
 * provides recovery actions ('Delete Lock File', 'Show Log'), and logs error diagnostics.
 */
export async function showJjError(
    ui: HostUi,
    error: unknown,
    prefix: string,
    jj?: JjService,
    log?: LoggerChannel,
    extraActions: string[] = [],
): Promise<string | undefined> {
    const message = getErrorMessage(error);
    let fullMessage = `${prefix}: ${message}`;

    const isLockError = JjService.isIndexLockError(error);
    const DELETE_LOCK = t('Delete Lock File');
    let lockPath: string | undefined;
    let actions = [...extraActions];

    if (isLockError && jj) {
        try {
            const repoRoot = await jj.getRepoRoot();
            lockPath = pathJoin([repoRoot, '.git', 'index.lock'], jj.system.platform);
            fullMessage = t(
                '{0}: Git index is locked. Another process may have crashed. Delete .git/index.lock to resolve.',
                prefix,
            );
            if (!actions.includes(DELETE_LOCK)) {
                actions = [DELETE_LOCK, ...actions];
            }
        } catch {
            // Ignore if we can't figure out the repo root
        }
    }

    if (!process.env.VITEST) {
        console.error(fullMessage, error);
    }
    log?.error(fullMessage, error !== undefined ? toError(error) : undefined);

    const SHOW_LOG = t('Show Log');
    const selection = await ui.showErrorMessage(fullMessage, SHOW_LOG, ...actions);

    if (selection === SHOW_LOG) {
        log?.show?.();
    } else if (selection === DELETE_LOCK && lockPath && jj?.system?.fs) {
        try {
            await jj.system.fs.unlink(lockPath);
            log?.info(`Deleted lock file at ${lockPath}`);
        } catch (e) {
            const errStr = getErrorMessage(e);
            log?.error(`Failed to delete lock file: ${errStr}`, toError(e));
            await ui.showErrorMessage(t('Failed to delete lock file: {0}', errStr));
        }
    }
    return selection;
}

/**
 * Runs an asynchronous task with a progress notification only if the task takes longer
 * than delayMs (default: 100ms), preventing UI flashes for fast operations.
 */
export async function withDelayedProgress<T>(
    ui: HostUi,
    title: string,
    task: () => Promise<T>,
    delayMs: number = 100,
): Promise<T> {
    let taskCompleted = false;
    let progressComplete: (() => void) | undefined;

    const timer = setTimeout(() => {
        if (taskCompleted) {
            return;
        }
        void ui
            .withProgress(
                title,
                () =>
                    new Promise<void>((resolve) => {
                        progressComplete = resolve;
                        if (taskCompleted) {
                            resolve();
                        }
                    }),
            )
            .then(undefined, () => {});
    }, delayMs);

    try {
        return await task();
    } finally {
        taskCompleted = true;
        clearTimeout(timer);
        if (progressComplete) {
            progressComplete();
        }
    }
}

export interface ResolveRepositoryOptions {
    args?: unknown[];
    host?: HostEnvironment;
    activeUri?: Uri;
}

/**
 * Resolves a repository from invocation arguments, host active document URI, or falls back to
 * the focused repository in the repository manager.
 */
export function resolveRepository(
    repositoryManager: JjRepositoryManager,
    options?: ResolveRepositoryOptions,
): JjRepository | undefined {
    let uri: Uri | undefined;

    // 1. Check if args contain URI, SCM object with rootUri, or resource group
    if (options?.args && options.args.length > 0) {
        for (const arg of options.args) {
            if (arg && typeof arg === 'object') {
                if ('rootUri' in arg) {
                    const scmObj = arg as { rootUri: unknown };
                    if (Uri.isUri(scmObj.rootUri)) {
                        uri = scmObj.rootUri;
                        break;
                    }
                } else if ('resourceUri' in arg) {
                    const stateObj = arg as { resourceUri: unknown };
                    if (Uri.isUri(stateObj.resourceUri)) {
                        uri = stateObj.resourceUri;
                        break;
                    }
                } else if ('resourceStates' in arg) {
                    const groupObj = arg as { resourceStates: unknown };
                    if (Array.isArray(groupObj.resourceStates) && groupObj.resourceStates.length > 0) {
                        const firstState = groupObj.resourceStates[0] as { resourceUri?: unknown };
                        if (firstState && Uri.isUri(firstState.resourceUri)) {
                            uri = firstState.resourceUri;
                            break;
                        }
                    }
                }
            }
        }
        if (!uri) {
            uri = extractUriFromArgs(options.args);
            if (uri) {
                repositoryManager.outputChannel.info(
                    `[resolveRepository] Extracted candidate URI from arguments: ${uri.toString()}`,
                );
            }
        }
    }

    // 2. Check active editor URI / document URI from options or host
    const candidateActiveUri = options?.activeUri ?? options?.host?.documents.getActiveDocumentUri?.();
    if (!uri && candidateActiveUri) {
        if (candidateActiveUri.scheme === 'jj-commit') {
            const { repoRoot } = parseCommitDetailsUri(candidateActiveUri);
            if (repoRoot) {
                uri = repoRoot;
                repositoryManager.outputChannel.info(
                    `[resolveRepository] Resolved candidate URI from active jj-commit editor repoRoot: ${uri.toString()}`,
                );
            }
        } else {
            uri = candidateActiveUri;
            repositoryManager.outputChannel.info(
                `[resolveRepository] Resolved candidate URI from active text editor: ${candidateActiveUri.toString()}`,
            );
        }
    }

    // 3. Resolve repository matching candidate URI or fall back to focused repository
    let repo = uri ? repositoryManager.getRepositoryForUri(uri) : undefined;
    if (!repo && uri) {
        repo = findRepositoryForSquashMsgUri(uri, repositoryManager.repositories, {
            tempDir: options?.host?.system?.fs?.tempDir,
            platform: options?.host?.system?.platform,
        });
    }
    if (repo) {
        repositoryManager.outputChannel.info(
            `[resolveRepository] Successfully resolved repository for URI: ${repo.rootUri.fsPath}`,
        );
    } else {
        if (uri) {
            repositoryManager.outputChannel.info(
                `[resolveRepository] No repository matched candidate URI: ${uri.toString()}`,
            );
        }
        repo = repositoryManager.focusedRepository;
        if (repo) {
            repositoryManager.outputChannel.info(
                `[resolveRepository] Fallback to focused repository: ${repo.rootUri.fsPath}`,
            );
        } else {
            repositoryManager.outputChannel.info(`[resolveRepository] No repository resolved.`);
        }
    }

    return repo;
}
