/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'pathe';
import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { Uri } from '../uri-utils';
import { getErrorMessage } from './command-utils';

export async function workspaceAddCommand(ctx: CommandContext): Promise<void> {
    const { jj } = ctx.repo;
    try {
        // 1. Find main workspace root
        const mainRoot = await jj.getMainWorkspaceRoot();

        // 2. Get workspaces location from config
        let workspacesLocation = ctx.host.config.get<string>('workspacesLocation') ?? '.workspaces';

        // Resolve relative paths against the main repo root
        if (!path.isAbsolute(workspacesLocation)) {
            workspacesLocation = path.resolve(mainRoot, workspacesLocation);
        }

        // 3. Prompt for workspace name
        const workspaceName = await ctx.host.ui.showInputBox({
            prompt: t('Enter a name for the new workspace'),
            placeHolder: t('e.g. my-feature'),
            validateInput: (value) => {
                if (!value || value.trim().length === 0) {
                    return t('Workspace name is required');
                }
                if (/[<>:"/\\|?*]/.test(value)) {
                    return t('Workspace name contains invalid characters');
                }
                return null;
            },
        });

        if (!workspaceName) {
            return;
        }

        const destination = path.join(workspacesLocation, workspaceName);

        // 4. Run jj workspace add
        await ctx.host.ui.withProgress(t('Creating workspace "{0}"...', workspaceName), async () => {
            // Ensure the parent directory (workspacesLocation) exists
            if (ctx.host.system?.fs) {
                await ctx.host.system.fs.mkdir(workspacesLocation, { recursive: true });
            }
            await jj.workspaceAdd(destination, workspaceName);
        });

        await ctx.repo.refresh();

        // 5. Success notification with "Open" action
        const openAction = t('Open Workspace');
        const result = await ctx.host.ui.showInformation(
            t('Workspace "{0}" created successfully.', workspaceName),
            openAction,
        );

        if (result === openAction) {
            const uri = Uri.file(destination);
            await ctx.host.nav.openFolder(uri, true);
        }
    } catch (e: unknown) {
        const message = getErrorMessage(e);
        await showJjError(
            ctx.host.ui,
            new Error(t('Failed to create workspace: {0}', message)),
            t('Workspace Add Error'),
            ctx.repo.jj,
            ctx.log,
        );
    }
}
