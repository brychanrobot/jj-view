/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { isRootCommit } from '../../utils/jj-utils';
import type { CommandContext } from '../host/command-context';
import { promptForRevision, showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { RevisionQuery } from './command-utils';

export interface ShowDetailsPayload {
    revision?: string;
}

export async function showDetailsCommand(ctx: CommandContext, payload?: ShowDetailsPayload): Promise<void> {
    const {
        repo,
        host: { ui, nav },
    } = ctx;
    const { jj } = repo;

    try {
        let revision = payload?.revision?.trim();
        if (!revision) {
            const prompted = await promptForRevision(ui, jj, {
                placeHolder: t('Select or enter a revision to view details'),
                emptyPrompt: t('Enter a revision expression to view details'),
                revisionQuery: RevisionQuery.visibleNonRoot(),
                repoRoot: repo.rootUri,
                nav,
            });
            revision = prompted?.trim();
        }

        if (!revision) {
            return;
        }

        const entries = await ui.withProgress(t('Loading details...'), () =>
            jj.getLog({ revision, limit: 2, omitChanges: true }),
        );
        if (entries.length === 0) {
            throw new Error(t('No log entry found for revision: {0}', revision));
        }
        if (entries.length > 1) {
            throw new Error(
                t(
                    'Revision "{0}" matched multiple commits. Specify a single revision (e.g. a commit ID or divergent offset).',
                    revision,
                ),
            );
        }
        const [logEntry] = entries;
        if (isRootCommit(logEntry)) {
            void ui.showInformation(t('Commit details are not available for the root commit.'));
            return;
        }
        await nav.openCommitDetails(
            repo.rootUri,
            logEntry.change_id,
            logEntry.change_id_shortest,
            logEntry.is_divergent,
            logEntry.change_id_offset,
        );
    } catch (e: unknown) {
        await showJjError(ui, e, t('Error showing details'), jj, ctx.log);
    }
}
