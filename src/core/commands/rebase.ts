/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';

export interface CommitMenuContext {
    commitId: string;
}

export interface RebaseOntoSelectedPayload {
    sourceId?: string;
    destinations?: string[];
}

export async function rebaseOntoSelectedCommand(
    ctx: CommandContext,
    payload?: RebaseOntoSelectedPayload,
): Promise<void> {
    const {
        repo,
        host: { ui },
    } = ctx;
    const sourceId = payload?.sourceId?.trim();
    if (!sourceId) {
        return;
    }

    const destinations = Array.from(
        new Set((payload?.destinations ?? []).map((id) => id.trim()).filter((id) => id.length > 0 && id !== sourceId)),
    );
    if (destinations.length === 0) {
        await showJjError(
            ui,
            new Error(t('No valid destination commits selected to rebase onto.')),
            t('Rebase Error'),
            repo.jj,
            ctx.log,
        );
        return;
    }

    try {
        await ui.withProgress(
            t('Rebasing {0} onto {1} dest(s)...', sourceId.substring(0, 8), destinations.length),
            () => repo.jj.rebase(sourceId, { target: destinations, mode: 'source' }),
        );
        await repo.refresh();
    } catch (err: unknown) {
        await showJjError(ui, err, t('Error rebasing'), repo.jj, ctx.log);
    }
}
