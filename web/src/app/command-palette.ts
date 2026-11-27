/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { t } from '../../../src/core/l10n';
import type { WebHostEnvironment } from '../host/web-host-environment';
import type { ContextKeyService } from '../menu/context-key-service';
import { DEFAULT_PACKAGE_JSON_CONTRIBUTES } from '../menu/default-menus';
import { resolveIconClass } from '../menu/menu-registry';
import { WhenEvaluator } from '../menu/when-evaluator';
import type { CommandPaletteEntry, QuickInputService } from '../quick-input/quick-input-service';
import type { StatusBarService } from '../status/status-bar-service';

export interface CommandPaletteOptions {
    activeQuickInput: QuickInputService;
    rootContext: ContextKeyService;
    activeStatusBar: StatusBarService;
    openQuickOpen: () => void | Promise<void>;
    openThemePicker: () => void | Promise<void>;
    openLanguagePicker?: () => void | Promise<void>;
    performCheckForUpdates: (interactive: boolean) => Promise<void>;
    performInstallUpdate: () => Promise<void>;
    webHostEnv?: WebHostEnvironment;
}

export function openCommandPalette(options: CommandPaletteOptions): void {
    const {
        activeQuickInput,
        rootContext,
        activeStatusBar,
        openQuickOpen,
        openThemePicker,
        openLanguagePicker,
        performCheckForUpdates,
        performInstallUpdate,
        webHostEnv,
    } = options;

    const rawCommands = DEFAULT_PACKAGE_JSON_CONTRIBUTES.commands || [];
    const paletteRules = DEFAULT_PACKAGE_JSON_CONTRIBUTES.menus?.commandPalette || [];

    // Map rules by command
    const ruleByCommand = new Map<string, (typeof paletteRules)[number]>();
    for (const rule of paletteRules) {
        ruleByCommand.set(rule.command, rule);
    }

    const commands: CommandPaletteEntry[] = [];
    const seenIds = new Set<string>();

    for (const cmd of rawCommands) {
        // Check omission rules from package.json commandPalette menu
        const rule = ruleByCommand.get(cmd.command);
        if (rule) {
            if (rule.when === 'false') {
                continue;
            }
            if (rule.when && !WhenEvaluator.evaluate(rule.when, rootContext)) {
                continue;
            }
        }

        seenIds.add(cmd.command);
        const iconClass = resolveIconClass(cmd.icon);
        commands.push({
            id: cmd.command,
            title: cmd.title,
            category: cmd.category,
            iconClass,
        });
    }

    const builtIns: CommandPaletteEntry[] = [
        {
            id: 'workbench.action.quickOpen',
            title: t('Go to File...'),
            category: t('File'),
            iconClass: 'codicon codicon-go-to-file',
        },
        {
            id: 'workbench.action.openSettings',
            title: t('Open Settings'),
            category: t('Preferences'),
            iconClass: 'codicon codicon-settings-gear',
        },
        {
            id: 'workbench.action.selectTheme',
            title: t('Color Theme'),
            category: t('Preferences'),
            iconClass: 'codicon codicon-color-mode',
        },
        {
            id: 'jj-view.selectLanguage',
            title: t('Configure Display Language'),
            category: t('Preferences'),
            iconClass: 'codicon codicon-globe',
        },
        {
            id: 'jj-view.showOutput',
            title: t('Show Output Log'),
            category: t('View'),
            iconClass: 'codicon codicon-output',
        },
        {
            id: 'jj-view.checkForUpdates',
            title: t('Check for Updates'),
            category: t('Help'),
            iconClass: 'codicon codicon-cloud-download',
        },
    ];

    const availableUpdate = activeStatusBar.state.updateAvailable;
    if (availableUpdate) {
        builtIns.push({
            id: 'jj-view.installUpdate',
            title: t('Update to v{0}', availableUpdate.latestVersion),
            category: t('Help'),
            iconClass: 'codicon codicon-cloud-download',
        });
    }

    for (const b of builtIns) {
        if (!seenIds.has(b.id)) {
            seenIds.add(b.id);
            commands.push(b);
        }
    }

    void activeQuickInput.openCommandPalette(commands, async (cmdId) => {
        if (cmdId === 'workbench.action.quickOpen') {
            await openQuickOpen();
            return;
        }
        if (cmdId === 'workbench.action.selectTheme') {
            await openThemePicker();
            return;
        }
        if (cmdId === 'jj-view.selectLanguage' && openLanguagePicker) {
            await openLanguagePicker();
            return;
        }
        if (webHostEnv) {
            await webHostEnv.commands.executeCommand(cmdId);
            return;
        }
        if (cmdId === 'jj-view.checkForUpdates') {
            await performCheckForUpdates(true);
            return;
        }
        if (cmdId === 'jj-view.installUpdate') {
            await performInstallUpdate();
        }
    });
}
