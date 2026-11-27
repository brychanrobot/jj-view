/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';

export interface EditPayload {
    revision?: string;
}

export async function editCommand(ctx: CommandContext, payload?: EditPayload): Promise<void> {
    const revision = payload?.revision;
    if (!revision) {
        return;
    }

    try {
        await ctx.host.ui.withProgress(t('Editing...'), () => ctx.repo.jj.edit(revision));
        await ctx.repo.refresh({ reason: 'after edit' });
    } catch (e: unknown) {
        await showJjError(ctx.host.ui, e, t('Error editing commit'), ctx.repo.jj, ctx.log);
    }
}
