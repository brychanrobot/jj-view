/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandContext } from '../host/command-context';
import { promptForRevision, showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { createRepoFileUri, createRevisionUri } from '../uri-utils';
import { RevisionQuery } from './command-utils';

export interface CompareAllFilesWithRevisionPayload {
    revision?: string;
}

export async function compareAllFilesWithRevisionCommand(
    ctx: CommandContext,
    payload?: CompareAllFilesWithRevisionPayload,
): Promise<void> {
    try {
        let revision = payload?.revision;
        if (!revision) {
            revision = await promptForRevision(ctx.host.ui, ctx.repo.jj, {
                placeHolder: t('Select an ancestor to compare with all files'),
                revisionQuery: RevisionQuery.ancestorsExcluding('@'),
                repoRoot: ctx.repo.rootUri,
                nav: ctx.host.nav,
            });
        }

        if (!revision) {
            return;
        }

        const rev = revision;
        const { jj } = ctx.repo;

        await ctx.host.ui.withProgress(t('Comparing {0} with all files...', rev), async (): Promise<void> => {
            const changes = await jj.getChangesBetween(rev, '@');

            if (changes.length === 0) {
                await ctx.host.ui.showInformation(t('No differences found between {0} and working copy.', rev));
                return;
            }

            const platform = jj.system.platform;
            const resources = changes.map((entry) => {
                const isAdded = entry.status === 'added';
                const isDeleted = entry.status === 'deleted';

                const leftPath = entry.oldPath || entry.path;
                const rightPath = entry.path;

                const leftUri = createRevisionUri(jj.workspaceRoot, leftPath, isAdded ? 'none' : rev, platform);
                const rightUri = isDeleted
                    ? createRevisionUri(jj.workspaceRoot, rightPath, 'none', platform)
                    : createRepoFileUri(jj.workspaceRoot, rightPath, 'file', { platform });

                return {
                    leftUri,
                    rightUri,
                    label: rightPath,
                    ...(entry.oldPath ? { oldLabel: entry.oldPath } : {}),
                    status: entry.status,
                };
            });

            const title = t('Compare {0} with Working Copy', rev);
            await ctx.host.nav.openMultiDiff(title, resources);
        });
    } catch (err: unknown) {
        await showJjError(ctx.host.ui, err, t('Failed to open comparison'), ctx.repo.jj, ctx.log);
    }
}
