/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { promptForRevision, showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { RevisionQuery } from './command-utils';

export interface AbandonPayload {
    revisions?: string[];
}

export async function abandonCommand(ctx: CommandContext, payload?: AbandonPayload): Promise<void> {
    let revisions = payload?.revisions ?? [];

    if (revisions.length === 0) {
        const input = await promptForRevision(ctx.host.ui, ctx.repo.jj, {
            placeHolder: t('Select revision to abandon'),
            revisionQuery: RevisionQuery.mutable(),
            repoRoot: ctx.repo.rootUri,
            nav: ctx.host.nav,
        });
        if (input) {
            revisions = [input];
        }
    }

    if (revisions.length === 0) {
        return;
    }

    try {
        await ctx.host.ui.withProgress(t('Abandoning...'), () => ctx.repo.jj.abandon(revisions));
        await ctx.repo.refresh({ reason: 'abandon' });
        await ctx.host.ui.showInformation(t('Abandoned {0} change(s).', revisions.length));
    } catch (e: unknown) {
        await showJjError(ctx.host.ui, e, t('Failed to abandon'), ctx.repo.jj, ctx.log);
    }
}
