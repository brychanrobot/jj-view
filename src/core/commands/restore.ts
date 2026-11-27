/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';

export interface RestorePayload {
    pathsByRevision: Record<string, string[]>;
}

export async function restoreCommand(ctx: CommandContext, payload?: RestorePayload): Promise<void> {
    const pathsByRevision = payload?.pathsByRevision ?? {};
    const entries = Object.entries(pathsByRevision);

    if (entries.length === 0) {
        return;
    }

    try {
        for (const [rev, paths] of entries) {
            if (rev === '@') {
                await ctx.host.ui.withProgress(t('Restoring files...'), () => ctx.repo.jj.restore(paths));
            } else {
                await ctx.host.ui.withProgress(t('Restoring files for {0}...', rev), () =>
                    ctx.repo.jj.restore(paths, { changesIn: rev }),
                );
            }
        }
        await ctx.repo.refresh({ reason: 'after restore' });
    } catch (e: unknown) {
        await showJjError(ctx.host.ui, e, t('Error restoring files'), ctx.repo.jj, ctx.log);
    }
}
