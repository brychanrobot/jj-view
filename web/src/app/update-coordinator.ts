/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { SystemUpdateInfo } from '../../../src/core/host/host-system';
import type { RemoteHostSystem } from '../../../src/core/host/remote-host-system';
import { t } from '../../../src/core/l10n';
import { Uri } from '../../../src/core/uri-utils';
import { toError } from '../../../src/utils/error-utils';
import type { WebHostEnvironment } from '../host/web-host-environment';
import type { NotificationService } from '../notifications/notification-service';
import type { StatusBarService } from '../status/status-bar-service';

export interface UpdateCoordinatorDeps {
    webHostEnv?: WebHostEnvironment;
    activeNotifications: NotificationService;
    statusBarService: StatusBarService;
    host?: RemoteHostSystem;
}

export class UpdateCoordinator {
    private promptedUpdateVersion: string | undefined;
    private readonly activeUpdateNotificationIds = new Set<string>();

    constructor(readonly deps: UpdateCoordinatorDeps) {}

    private dismissActiveUpdateNotifications(): void {
        for (const id of this.activeUpdateNotificationIds) {
            this.deps.activeNotifications.dismiss(id);
        }
        this.activeUpdateNotificationIds.clear();
    }

    handleUpdateInfo(info: SystemUpdateInfo, interactive: boolean): void {
        const { statusBarService, activeNotifications, webHostEnv } = this.deps;
        if (info.updateAvailable) {
            const existing = statusBarService.state.updateAvailable;
            statusBarService.setUpdateAvailable({
                currentVersion: info.currentVersion,
                latestVersion: info.latestVersion,
                releaseUrl: info.releaseUrl,
                releaseNotes: info.releaseNotes,
                prerelease: info.prerelease,
                updating: Boolean(existing && existing.latestVersion === info.latestVersion && existing.updating),
            });

            if (interactive || this.promptedUpdateVersion !== info.latestVersion) {
                this.promptedUpdateVersion = info.latestVersion;
                this.dismissActiveUpdateNotifications();
                const updateAction = t('Update & Restart');
                const releaseNotesAction = t('Release Notes');
                const promptPromise = activeNotifications.showInformation(
                    t('JJ View v{0} is available (current: v{1}).', info.latestVersion, info.currentVersion),
                    updateAction,
                    releaseNotesAction,
                );
                const latestId = activeNotifications.items.at(-1)?.id;
                if (latestId) {
                    this.activeUpdateNotificationIds.add(latestId);
                }
                void promptPromise.then((choice) => {
                    if (latestId) {
                        this.activeUpdateNotificationIds.delete(latestId);
                    }
                    if (choice === updateAction) {
                        void this.performInstallUpdate();
                    } else if (choice === releaseNotesAction && info.releaseUrl) {
                        void webHostEnv?.nav.openExternal(Uri.parse(info.releaseUrl));
                    }
                });
            }
            return;
        }

        statusBarService.setUpdateAvailable(undefined);
        if (interactive) {
            if (!info.canSelfUpdate) {
                void activeNotifications.showInformation(
                    t('JJ View is at v{0} (self-update is not enabled for development builds).', info.currentVersion),
                );
            } else {
                void activeNotifications.showInformation(t('JJ View v{0} is up to date.', info.currentVersion));
            }
        }
    }

    async performCheckForUpdates(interactive: boolean): Promise<void> {
        const targetHost = this.deps.host ?? this.deps.webHostEnv?.system;
        if (!targetHost?.checkUpdate) {
            return;
        }
        try {
            const info = await targetHost.checkUpdate({ force: interactive });
            this.handleUpdateInfo(info, interactive);
        } catch (err) {
            if (interactive) {
                void this.deps.activeNotifications.showErrorMessage(
                    t('Failed to check for updates: {0}', toError(err).message),
                );
            }
        }
    }

    async performInstallUpdate(): Promise<void> {
        const targetHost = this.deps.host ?? this.deps.webHostEnv?.system;
        const applyUpdate = targetHost?.applyUpdate?.bind(targetHost);
        if (!applyUpdate) {
            return;
        }
        const currentUpdate = this.deps.statusBarService.state.updateAvailable;
        if (currentUpdate?.updating) {
            return;
        }
        this.dismissActiveUpdateNotifications();
        if (currentUpdate) {
            this.deps.statusBarService.setUpdateAvailable({
                ...currentUpdate,
                updating: true,
            });
        }
        const targetLabel = currentUpdate ? `v${currentUpdate.latestVersion}` : t('latest release');
        try {
            const res = await this.deps.statusBarService.withProgress(
                t('Updating JJ View to {0}...', targetLabel),
                async () => {
                    return await applyUpdate({
                        prerelease: currentUpdate?.prerelease,
                    });
                },
            );
            this.deps.statusBarService.setUpdateAvailable(undefined);
            const statusMsg = res.restarting
                ? t('Updated to v{0}. Restarting daemon...', res.updatedVersion)
                : t('Updated to v{0}.', res.updatedVersion);
            this.deps.statusBarService.setMessage(statusMsg, 10000);
        } catch (err) {
            if (currentUpdate) {
                this.deps.statusBarService.setUpdateAvailable({
                    ...currentUpdate,
                    updating: false,
                });
            }
            void this.deps.activeNotifications.showErrorMessage(t('Self-update failed: {0}', toError(err).message));
        }
    }
}
