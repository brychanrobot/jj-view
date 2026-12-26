/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';

export interface NewAfterPayload {
    revisions: string[];
    noEdit?: boolean;
}

export async function newAfterCommand(ctx: CommandContext, payload?: NewAfterPayload): Promise<void> {
    const revisions = payload?.revisions ?? ['@'];
    const noEdit = payload?.noEdit;

    if (revisions.length === 0) {
        await showJjError(
            ctx.host.ui,
            new Error(t('No commit selected to create a new change after.')),
            t('New After Error'),
            ctx.repo.jj,
            ctx.log,
        );
        return;
    }

    try {
        await ctx.host.ui.withProgress(t('Creating new change...'), () =>
            ctx.repo.jj.new({ insertAfter: revisions, noEdit }),
        );
        await ctx.repo.refresh();
    } catch (e: unknown) {
        await showJjError(
            ctx.host.ui,
            e,
            t('Error creating new commit after {0}', revisions.join(', ')),
            ctx.repo.jj,
            ctx.log,
        );
    }
}
