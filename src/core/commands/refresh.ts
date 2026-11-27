/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { MANUAL_REFRESH_REASON } from '../code-forge-service';
import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';

export async function refreshCommand(ctx: CommandContext): Promise<void> {
    try {
        await ctx.repo.refresh({ reason: MANUAL_REFRESH_REASON, forceSnapshot: true });
    } catch (err: unknown) {
        await showJjError(ctx.host.ui, err, t('Error refreshing'), ctx.repo.jj, ctx.log);
    }
}
