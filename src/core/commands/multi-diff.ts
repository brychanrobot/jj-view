/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { createDiffUris } from '../uri-utils';

const SHORT_CHANGE_ID_LENGTH = 8;
const MAX_TITLE_LENGTH = 100;

export interface ShowMultiFileDiffPayload {
    revision?: string;
}

export async function showMultiFileDiffCommand(ctx: CommandContext, payload?: ShowMultiFileDiffPayload): Promise<void> {
    try {
        const revision = payload?.revision || '@';

        await ctx.host.ui.withProgress(t('Preparing multi-file diff for {0}...', revision), async (): Promise<void> => {
            const { jj } = ctx.repo;
            // Resolve to concrete change ID so both diff sides use the jj-view content provider
            const [logEntry] = await jj.getLog({ revision, limit: 1, omitChanges: true });
            const changeId = logEntry?.change_id ?? revision;
            const editableMutableDiffs = ctx.host.config.get<boolean>('editableMutableDiffs', true) ?? true;
            const editable = (logEntry ? !logEntry.is_immutable : false) && editableMutableDiffs;
            const description = logEntry?.description ?? (await jj.getDescription(changeId));

            const changes = await jj.getChanges(changeId);

            if (changes.length === 0) {
                await ctx.host.ui.showInformation(t('No changes found in revision {0}.', changeId));
                return;
            }

            const diffOptions = {
                editable,
                workingCopyChangeId: logEntry?.is_current_working_copy ? changeId : undefined,
                platform: jj.system.platform,
            };

            const resources = changes.map((entry) => {
                const { leftUri, rightUri } = createDiffUris(entry, changeId, jj.workspaceRoot, diffOptions);
                return {
                    leftUri,
                    rightUri,
                    label: entry.path,
                    ...(entry.oldPath ? { oldLabel: entry.oldPath } : {}),
                    status: entry.status,
                };
            });

            const firstLine = description.split('\n')[0].trim();
            const shortId = changeId.slice(0, SHORT_CHANGE_ID_LENGTH);
            const rawTitle = firstLine ? `${shortId}: ${firstLine}` : t('Changes in {0}', shortId);
            const title =
                rawTitle.length > MAX_TITLE_LENGTH ? `${rawTitle.slice(0, MAX_TITLE_LENGTH - 3)}...` : rawTitle;
            await ctx.host.nav.openMultiDiff(title, resources);
        });
    } catch (err: unknown) {
        await showJjError(ctx.host.ui, err, t('Failed to open multi-file diff'), ctx.repo.jj, ctx.log);
    }
}
