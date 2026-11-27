/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { promptForRevision, showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { pathBasename } from '../path-utils';
import { createRevisionUri, type Uri } from '../uri-utils';
import { RevisionQuery } from './command-utils';

export interface CompareFileWithRevisionPayload {
    fileUri?: Uri;
    revision?: string;
}

export async function compareFileWithRevisionCommand(
    ctx: CommandContext,
    payload?: CompareFileWithRevisionPayload,
): Promise<void> {
    try {
        const fileUri = payload?.fileUri;

        if (!fileUri || fileUri.scheme !== 'file') {
            await showJjError(
                ctx.host.ui,
                new Error(t('No workspace file selected for comparison.')),
                t('Compare File Error'),
                ctx.repo.jj,
                ctx.log,
            );
            return;
        }

        const platform = ctx.repo.jj.system.platform;
        const fileName = pathBasename(fileUri.fsPath, platform);
        let revision = payload?.revision;
        if (!revision) {
            revision = await promptForRevision(ctx.host.ui, ctx.repo.jj, {
                placeHolder: t('Select an ancestor to compare {0} with', fileName),
                emptyPrompt: t('Compare {0} with revision', fileName),
                revisionQuery: RevisionQuery.ancestorsExcluding('@'),
                repoRoot: ctx.repo.rootUri,
                nav: ctx.host.nav,
            });
        }

        if (!revision) {
            return;
        }

        const { jj } = ctx.repo;
        const leftUri = createRevisionUri(jj.workspaceRoot, fileUri.fsPath, revision, platform);

        const title = t('{0} ({1} ↔ Working Copy)', fileName, revision);
        await ctx.host.nav.openDiff(leftUri, fileUri, title);
    } catch (err: unknown) {
        await showJjError(ctx.host.ui, err, t('Failed to compare file'), ctx.repo.jj, ctx.log);
    }
}
