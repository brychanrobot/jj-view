/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { promptForRevision, showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { pathBasename, pathJoin } from '../path-utils';
import type { Uri } from '../uri-utils';
import { RevisionQuery, resolveWorkspaceRelativePath } from './command-utils';

export { resolveWorkspaceRelativePath };

export interface RestoreFileFromRevisionPayload {
    fileUri?: Uri;
    revision?: string;
}

export async function restoreFileFromRevisionCommand(
    ctx: CommandContext,
    payload?: RestoreFileFromRevisionPayload,
): Promise<void> {
    try {
        const fileUri = payload?.fileUri;

        if (!fileUri || fileUri.scheme !== 'file' || !fileUri.fsPath) {
            await showJjError(
                ctx.host.ui,
                new Error(t('No workspace file selected to restore.')),
                t('Restore File Error'),
                ctx.repo.jj,
                ctx.log,
            );
            return;
        }

        const platform = ctx.repo.jj.system.platform;
        const relPath = await resolveWorkspaceRelativePath(
            ctx.repo.jj.workspaceRoot,
            fileUri.fsPath,
            ctx.host.system?.fs,
            platform,
        );
        if (relPath === undefined) {
            await showJjError(
                ctx.host.ui,
                new Error(t('Selected file is outside the repository workspace.')),
                t('Restore File Error'),
                ctx.repo.jj,
                ctx.log,
            );
            return;
        }

        let isDirectory = relPath === '' || relPath === '.';
        if (!isDirectory && ctx.host.system?.fs) {
            try {
                const resolvedFsPath = pathJoin([ctx.repo.jj.workspaceRoot, relPath], platform);
                const stat = await ctx.host.system.fs.stat(resolvedFsPath);
                isDirectory = stat.isDirectory();
            } catch {
                // Path does not exist on disk yet (e.g. restoring a deleted file); proceed.
            }
        }

        if (isDirectory) {
            await showJjError(
                ctx.host.ui,
                new Error(t('Cannot restore a directory. Please select a workspace file.')),
                t('Restore File Error'),
                ctx.repo.jj,
                ctx.log,
            );
            return;
        }

        const fileName = pathBasename(fileUri.fsPath, platform);
        let revision = payload?.revision?.trim() || undefined;
        if (!revision) {
            revision = await promptForRevision(ctx.host.ui, ctx.repo.jj, {
                placeHolder: t('Select a revision to restore {0} from', fileName),
                emptyPrompt: t('Restore {0} from revision', fileName),
                revisionQuery: RevisionQuery.visible(),
                repoRoot: ctx.repo.rootUri,
                nav: ctx.host.nav,
            });
        }

        const targetRevision = revision?.trim();
        if (!targetRevision) {
            return;
        }

        const matches = await ctx.repo.jj.getLog({ revision: targetRevision, limit: 2, omitChanges: true });
        if (matches.length === 0) {
            throw new Error(t('No revision found for: {0}', targetRevision));
        }
        if (matches.length > 1) {
            throw new Error(
                t('Revision expression "{0}" matched multiple revisions; specify a single revision.', targetRevision),
            );
        }
        const resolvedCommitId = matches[0].commit_id;

        await ctx.host.ui.withProgress(t('Restoring {0} from {1}...', fileName, targetRevision), async () => {
            await ctx.host.documents.saveIfDirty(fileUri);
            await ctx.repo.jj.restore([relPath], { from: resolvedCommitId, exact: true });
        });
        await ctx.repo.refresh({ reason: 'restoreFileFrom' });
    } catch (err: unknown) {
        await showJjError(ctx.host.ui, err, t('Failed to restore file from revision'), ctx.repo.jj, ctx.log);
    }
}
