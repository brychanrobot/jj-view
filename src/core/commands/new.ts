/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';

export interface NewPayload {
    parents?: string[];
    noEdit?: boolean;
}

export async function newCommand(ctx: CommandContext, payload?: NewPayload): Promise<void> {
    const parents = payload?.parents;
    const noEdit = payload?.noEdit;
    try {
        await ctx.host.ui.withProgress(t('Creating new change...'), () => ctx.repo.jj.new({ parents, noEdit }));
        await ctx.repo.refresh({ reason: 'after new' });
    } catch (e: unknown) {
        await showJjError(ctx.host.ui, e, t('Error creating new commit'), ctx.repo.jj, ctx.log);
    }
}
