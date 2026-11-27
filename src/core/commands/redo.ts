/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';

export async function redoCommand(ctx: CommandContext): Promise<void> {
    const {
        repo,
        host: { ui },
    } = ctx;
    try {
        await ui.withProgress(t('Redoing...'), () => repo.jj.redo());
        await repo.refresh({ reason: 'redo' });
    } catch (e: unknown) {
        await showJjError(ui, e, t('Error redoing'), repo.jj, ctx.log);
    }
}
