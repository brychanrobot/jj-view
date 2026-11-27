/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { promptSelectOrCreate, showJjError } from '../host/ui-helpers';
import { t } from '../l10n';

export interface SetBookmarkPayload {
    revision?: string;
    name?: string;
}

export async function setBookmarkCommand(ctx: CommandContext, payload?: SetBookmarkPayload): Promise<void> {
    const revision = payload?.revision;
    if (!revision) {
        return;
    }

    try {
        let name = payload?.name?.trim() || undefined;
        if (!name) {
            const bookmarks = await ctx.host.ui.withProgress(t('Fetching bookmarks...'), () =>
                ctx.repo.jj.getBookmarks(),
            );
            const activeProvider = ctx.repo.codeForge?.activeProvider;
            const isManaged = activeProvider?.isManagedBookmark;

            name = await promptSelectOrCreate(ctx.host.ui, {
                placeHolder: t('Select a bookmark to move, or type a new name to create'),
                items: bookmarks
                    .filter((b) => !b.remote && !isManaged?.call(activeProvider, b.name))
                    .map((b) => ({ label: b.name, description: t('Move bookmark') })),
            });

            if (!name) {
                return;
            }
        }

        await ctx.host.ui.withProgress(t('Setting bookmark {0}...', name), () =>
            ctx.repo.jj.moveBookmark(name, revision),
        );
        await ctx.repo.refresh({ reason: 'after bookmark set' });
    } catch (e: unknown) {
        await showJjError(ctx.host.ui, e, t('Error setting bookmark'), ctx.repo.jj, ctx.log);
    }
}
