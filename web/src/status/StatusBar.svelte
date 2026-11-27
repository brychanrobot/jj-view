<!--
  Copyright 2026 Google LLC
  SPDX-License-Identifier: Apache-2.0
-->
<script lang="ts">
import { onDestroy, onMount } from 'svelte';
import { t } from '../../../src/core/l10n';
import type { NotificationService } from '../notifications/notification-service';
import type { StatusBarService, StatusBarState } from './status-bar-service';

interface Props {
    service: StatusBarService;
    notificationService?: NotificationService;
    activeProcessCount?: number;
    onOpenProcessMonitor?: () => void;
    onOpenOutput?: () => void;
    onOpenSettings?: () => void;
    onTriggerUpdate?: () => void;
}

let {
    service,
    notificationService,
    activeProcessCount = 0,
    onOpenProcessMonitor,
    onOpenOutput,
    onOpenSettings,
    onTriggerUpdate,
}: Props = $props();

// svelte-ignore state_referenced_locally
let state = $state<StatusBarState>(service.state);
// svelte-ignore state_referenced_locally
let notificationCount = $state<number>(notificationService?.items.length ?? 0);

let unsubscribeStatus: (() => void) | null = null;
let unsubscribeNotifications: (() => void) | null = null;

onMount(() => {
    state = service.state;
    const statusSub = service.onDidChangeStatus((newState) => {
        state = newState;
    });
    unsubscribeStatus = statusSub.dispose;

    if (notificationService) {
        notificationCount = notificationService.items.length;
        const notifSub = notificationService.onDidChangeNotifications((items) => {
            notificationCount = items.length;
        });
        unsubscribeNotifications = notifSub.dispose;
    }
});

onDestroy(() => {
    if (unsubscribeStatus) {
        unsubscribeStatus();
    }
    if (unsubscribeNotifications) {
        unsubscribeNotifications();
    }
});

const progress = $derived(state.progress);
const statusMessage = $derived(state.statusMessage);
const workingCopy = $derived(state.workingCopy);
const connection = $derived(state.connection);
const updateAvailable = $derived(state.updateAvailable);
</script>

<footer class="app-status-bar" data-testid="status-bar" role="status">
    <div class="status-section status-left">
        {#if workingCopy?.changeId}
            <div
                class="status-item working-copy-item"
                data-testid="status-working-copy"
                title={workingCopy.bookmark
                    ? t('Working Copy: {0} ({1})', workingCopy.changeId, workingCopy.bookmark)
                    : t('Working Copy: {0}', workingCopy.changeId)}
            >
                <i class="codicon codicon-git-commit" aria-hidden="true"></i>
                <span class="status-label">{workingCopy.changeId.slice(0, 8)}</span>
                {#if workingCopy.bookmark}
                    <span class="status-sublabel">({workingCopy.bookmark})</span>
                {/if}
            </div>
        {/if}

        {#if progress.active}
            <div
                class="status-item progress-item"
                data-testid="status-progress"
                title={progress.title || t('In progress...')}
            >
                <i class="codicon codicon-sync codicon-modifier-spin" aria-hidden="true"></i>
                {#if progress.title}
                    <span class="status-label">{progress.title}</span>
                {/if}
            </div>
        {:else if statusMessage}
            <div
                class="status-item message-item"
                data-testid="status-message"
                title={statusMessage.text}
            >
                <i class="codicon codicon-info" aria-hidden="true"></i>
                <span class="status-label">{statusMessage.text}</span>
            </div>
        {/if}
    </div>

    <div class="status-section status-right">
        {#if updateAvailable}
            <button
                type="button"
                class="status-item status-btn update-item"
                class:updating={updateAvailable.updating}
                data-testid="status-update-btn"
                disabled={updateAvailable.updating}
                aria-label={updateAvailable.updating
                    ? t('Updating to v{0}...', updateAvailable.latestVersion)
                    : t('Update to v{0}', updateAvailable.latestVersion)}
                title={updateAvailable.updating
                    ? t('Downloading and installing JJ View v{0}...', updateAvailable.latestVersion)
                    : t('JJ View v{0} available (current: v{1}) — Click to update and restart', updateAvailable.latestVersion, updateAvailable.currentVersion)}
                onclick={() => onTriggerUpdate?.()}
            >
                <i
                    class="codicon {updateAvailable.updating ? 'codicon-sync codicon-modifier-spin' : 'codicon-cloud-download'}"
                    aria-hidden="true"
                ></i>
                <span class="status-label">
                    {updateAvailable.updating
                        ? t('Updating to v{0}...', updateAvailable.latestVersion)
                        : t('Update to v{0}', updateAvailable.latestVersion)}
                </span>
            </button>
        {/if}

        <div
            class="status-item connection-item"
            data-testid="status-connection"
            data-status={connection}
            title={t('Daemon: {0}', connection === 'connected' ? t('Host Connected') : connection === 'connecting' ? t('Connecting...') : t('Disconnected'))}
        >
            <i class="codicon codicon-radio-tower" aria-hidden="true"></i>
            <span class="status-label">
                {connection === 'connected' ? t('Host Connected') : connection === 'connecting' ? t('Connecting...') : t('Disconnected')}
            </span>
        </div>

        {#if notificationService}
            <button
                type="button"
                class="status-item status-btn bell-item"
                data-testid="status-notifications-btn"
                title={notificationCount > 0 ? t('{0} active notification(s)', notificationCount) : t('Notifications')}
                onclick={() => {
                    if (notificationCount > 0) {
                        notificationService?.clearAll();
                    }
                }}
            >
                <i class="codicon codicon-bell" aria-hidden="true"></i>
                {#if notificationCount > 0}
                    <span class="notification-badge" data-testid="status-notification-badge">{notificationCount}</span>
                {/if}
            </button>
        {/if}

        {#if onOpenProcessMonitor}
            <button
                type="button"
                class="status-item status-btn monitor-item"
                class:active-processes={activeProcessCount > 0}
                data-testid="status-process-monitor-btn"
                aria-label={t('Process & Performance Monitor')}
                title={activeProcessCount > 0
                    ? t('{0} JJ process(es) running — Click to open Process & Performance Monitor', activeProcessCount)
                    : t('Process & Performance Monitor')}
                onclick={() => onOpenProcessMonitor()}
            >
                <i
                    class="codicon {activeProcessCount > 0 ? 'codicon-sync codicon-modifier-spin' : 'codicon-pulse'}"
                    aria-hidden="true"
                ></i>
                {#if activeProcessCount > 0}
                    <span class="notification-badge" data-testid="status-process-count-badge">{activeProcessCount}</span>
                {/if}
            </button>
        {/if}

        {#if onOpenOutput}
            <button
                type="button"
                class="status-item status-btn output-item"
                data-testid="status-output-btn"
                aria-label={t('Output Log')}
                title={t('Output Log')}
                onclick={() => onOpenOutput()}
            >
                <i class="codicon codicon-output" aria-hidden="true"></i>
            </button>
        {/if}

        {#if onOpenSettings}
            <button
                type="button"
                class="status-item status-btn settings-item"
                data-testid="status-settings-btn"
                aria-label={t('Settings')}
                title={t('Settings')}
                onclick={() => onOpenSettings()}
            >
                <i class="codicon codicon-gear" aria-hidden="true"></i>
            </button>
        {/if}
    </div>
</footer>

<style>
.app-status-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 24px;
    width: 100%;
    background-color: var(--vscode-statusBar-background, var(--vscode-editor-background));
    color: var(--vscode-statusBar-foreground, var(--vscode-descriptionForeground));
    border-top: 1px solid var(--vscode-statusBar-border, var(--vscode-widget-border));
    font-family: var(--vscode-font-family);
    font-size: 11px;
    user-select: none;
    padding: 0 8px;
    box-sizing: border-box;
    flex-shrink: 0;
    z-index: 100;
}

.status-section {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 100%;
}

.status-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 100%;
    padding: 0 6px;
    border-radius: 3px;
    color: var(--vscode-statusBar-foreground, var(--vscode-descriptionForeground));
    font-size: 11px;
    white-space: nowrap;
}

.status-btn {
    background: transparent;
    border: none;
    cursor: pointer;
    font-family: inherit;
}

.status-item:hover,
.status-btn:hover {
    background-color: var(
        --vscode-statusBarItem-hoverBackground,
        color-mix(in srgb, var(--vscode-foreground) 12%, transparent)
    );
    color: var(--vscode-foreground);
}

.working-copy-item {
    font-weight: 500;
}

.status-sublabel {
    opacity: 0.75;
}

.progress-item {
    color: var(--vscode-charts-blue, var(--vscode-focusBorder));
}

.progress-item i,
.monitor-item.active-processes i,
.update-item.updating i {
    animation: codicon-spin 1.2s infinite linear;
}

.update-item {
    color: var(--vscode-statusBarItem-prominentForeground, var(--vscode-button-foreground));
    background-color: var(
        --vscode-statusBarItem-prominentBackground,
        color-mix(in srgb, var(--vscode-button-background, var(--vscode-focusBorder)) 85%, transparent)
    );
    font-weight: 600;
    height: 18px;
    padding: 0 8px;
}

.update-item:hover:not(:disabled) {
    color: var(--vscode-statusBarItem-prominentForeground, var(--vscode-button-foreground));
    background-color: var(
        --vscode-statusBarItem-prominentHoverBackground,
        var(--vscode-button-hoverBackground, var(--vscode-focusBorder))
    );
}

.update-item:disabled {
    opacity: 0.75;
    cursor: default;
}

@keyframes codicon-spin {
    100% {
        transform: rotate(360deg);
    }
}

.message-item {
    color: var(--vscode-foreground);
}

.connection-item[data-status="connected"] i {
    color: var(--vscode-charts-green, var(--vscode-gitDecoration-addedResourceForeground, var(--vscode-foreground)));
}

.connection-item[data-status="disconnected"] i {
    color: var(--vscode-charts-red, var(--vscode-errorForeground, var(--vscode-foreground)));
}

.connection-item[data-status="connecting"] i {
    color: var(--vscode-charts-yellow, var(--vscode-editorWarning-foreground, var(--vscode-foreground)));
}

.notification-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    border-radius: 7px;
    background-color: var(--vscode-badge-background, var(--vscode-button-background));
    color: var(--vscode-badge-foreground, var(--vscode-button-foreground));
    font-size: 9px;
    font-weight: 600;
    line-height: 1;
}

.status-btn:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: -1px;
}
</style>

