/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import type { CommandContext } from '../host/command-context';
import type { HostPlatform } from '../host/host-system';
import { createQuickPickHighlightTracker, promptForRevision, showJjError } from '../host/ui-helpers';
import type { JjLogEntry } from '../jj-types';
import { t } from '../l10n';
import { pathJoin, toFsComparisonKey } from '../path-utils';
import { getSquashStorageDir } from '../squash-storage';
import { Uri } from '../uri-utils';
import { RevisionQuery } from './command-utils';

export { getSquashStorageDir };

const SquashMetaSchema = z.object({
    revision: z.string(),
    parentRev: z.string(),
    workspaceRoot: z.string().optional(),
});
type SquashMeta = z.infer<typeof SquashMetaSchema>;

export interface SquashRevisionIntoParentPayload {
    revision?: string;
    targetParent?: string;
}

export interface SquashRevisionIntoAncestorPayload {
    revision?: string;
    ancestorRevision?: string;
}

export interface PerformSquashRevisionOptions {
    useDestinationMessage?: boolean;
}

const inProgressCompletions = new Set<string>();

export function isSquashInProgress(workspaceRoot: string, platform?: HostPlatform | string): boolean {
    const normRoot = toFsComparisonKey(workspaceRoot, platform);
    return inProgressCompletions.has(normRoot);
}

async function resolveTargetParent(
    ctx: CommandContext,
    sourceEntry: JjLogEntry,
    explicitTargetParent?: string,
): Promise<string | undefined> {
    if (explicitTargetParent) {
        return explicitTargetParent;
    }

    if (!sourceEntry.parents || sourceEntry.parents.length === 0) {
        await showJjError(
            ctx.host.ui,
            new Error(t('Cannot squash a root revision.')),
            t('Squash Revision Error'),
            ctx.repo.jj,
            ctx.log,
        );
        return undefined;
    }

    if (sourceEntry.parents.length === 1) {
        return sourceEntry.parents[0].commit_id;
    }

    const items = sourceEntry.parents.map((p) => ({
        label: p.change_id.substring(0, 8),
        description: p.commit_id.substring(0, 8),
        value: p.commit_id,
        changeId: p.change_id,
    }));

    const tracker = createQuickPickHighlightTracker({
        repoRoot: ctx.repo.rootUri,
        nav: ctx.host.nav,
        getItemRevision: (item) => item.changeId ?? String(item.value ?? item.label),
    });

    let selected: (typeof items)[number] | undefined;

    try {
        selected = await ctx.host.ui.showQuickPick(items, {
            placeHolder: t('Select which parent to squash into'),
            matchOnDescription: true,
            onDidChangeActive: tracker.onDidChangeActive,
            onDidChangeValue: tracker.onDidChangeValue,
        });
    } finally {
        tracker.cleanup();
    }

    return selected?.value;
}

async function resolveTargetAncestor(
    ctx: CommandContext,
    revision: string,
    explicitAncestor?: string,
): Promise<string | undefined> {
    if (explicitAncestor) {
        return explicitAncestor;
    }

    return await promptForRevision(ctx.host.ui, ctx.repo.jj, {
        placeHolder: t('Select which ancestor to squash into'),
        revisionQuery: RevisionQuery.mutableAncestorsExcluding(revision),
        repoRoot: ctx.repo.rootUri,
        nav: ctx.host.nav,
    });
}

async function executeSquashIntoParent(
    ctx: CommandContext,
    payload: SquashRevisionIntoParentPayload | undefined,
    options: PerformSquashRevisionOptions,
): Promise<void> {
    const revision = payload?.revision || '@';

    try {
        const [sourceEntry] = await ctx.repo.jj.getLog({ revision, omitChanges: true });
        if (!sourceEntry) {
            return;
        }

        const targetParent = await resolveTargetParent(ctx, sourceEntry, payload?.targetParent);
        if (!targetParent) {
            return;
        }

        await performSquashRevision(ctx, revision, targetParent, sourceEntry.description, options);
        await ctx.repo.refresh({ reason: 'after squash revision into parent' });
    } catch (e: unknown) {
        await showJjError(ctx.host.ui, e, t('Error squashing revision into parent'), ctx.repo.jj, ctx.log);
    }
}

async function executeSquashIntoAncestor(
    ctx: CommandContext,
    payload: SquashRevisionIntoAncestorPayload | undefined,
    options: PerformSquashRevisionOptions,
): Promise<void> {
    const revision = payload?.revision || '@';

    try {
        const selectedAncestorRev = await resolveTargetAncestor(ctx, revision, payload?.ancestorRevision);
        if (!selectedAncestorRev) {
            return;
        }

        const sourceDescription = options.useDestinationMessage
            ? undefined
            : (await ctx.repo.jj.getLog({ revision, omitChanges: true }))[0]?.description;

        await performSquashRevision(ctx, revision, selectedAncestorRev, sourceDescription, options);
        await ctx.repo.refresh({ reason: 'after squash revision into ancestor' });
    } catch (e: unknown) {
        await showJjError(ctx.host.ui, e, t('Error squashing revision into ancestor'), ctx.repo.jj, ctx.log);
    }
}

/**
 * Squashes a revision into its parent, prompting to merge descriptions if both have one.
 */
export async function squashRevisionIntoParentCommand(
    ctx: CommandContext,
    payload?: SquashRevisionIntoParentPayload,
): Promise<void> {
    await executeSquashIntoParent(ctx, payload, { useDestinationMessage: false });
}

/**
 * Squashes a revision into its parent while keeping the parent's description.
 */
export async function squashRevisionIntoParentKeepMessageCommand(
    ctx: CommandContext,
    payload?: SquashRevisionIntoParentPayload,
): Promise<void> {
    await executeSquashIntoParent(ctx, payload, { useDestinationMessage: true });
}

/**
 * Squashes a revision into a selected mutable ancestor, prompting to merge descriptions if both have one.
 */
export async function squashRevisionIntoAncestorCommand(
    ctx: CommandContext,
    payload?: SquashRevisionIntoAncestorPayload,
): Promise<void> {
    await executeSquashIntoAncestor(ctx, payload, { useDestinationMessage: false });
}

/**
 * Squashes a revision into a selected mutable ancestor while keeping the ancestor's description.
 */
export async function squashRevisionIntoAncestorKeepMessageCommand(
    ctx: CommandContext,
    payload?: SquashRevisionIntoAncestorPayload,
): Promise<void> {
    await executeSquashIntoAncestor(ctx, payload, { useDestinationMessage: true });
}

async function performSquashRevision(
    ctx: CommandContext,
    revision: string,
    intoRevision: string,
    sourceDescription?: string,
    options: PerformSquashRevisionOptions = {},
): Promise<void> {
    if (options.useDestinationMessage) {
        await ctx.host.ui.withProgress(t('Squashing revision...'), () =>
            ctx.repo.jj.squashRevision({ revision, intoRevision, useDestinationMessage: true }),
        );
        return;
    }

    const hasSourceDesc = sourceDescription && sourceDescription.trim().length > 0;
    const [parentEntry] = await ctx.repo.jj.getLog({ revision: intoRevision, omitChanges: true });
    if (!parentEntry) {
        throw new Error(t('Failed to fetch log for revision {0}', intoRevision));
    }
    const parentDescription = parentEntry.description || '';
    const hasParentDesc = parentDescription.trim().length > 0;

    if (hasSourceDesc && hasParentDesc) {
        await openSquashDescriptionEditor(ctx, revision, sourceDescription || '', intoRevision, parentDescription);
        return;
    }

    await ctx.host.ui.withProgress(t('Squashing revision...'), () =>
        ctx.repo.jj.squashRevision({ revision, intoRevision }),
    );
}

async function openSquashDescriptionEditor(
    ctx: CommandContext,
    revision: string,
    sourceDesc: string,
    parentRev: string,
    parentDesc: string,
) {
    const combined = `${parentDesc.trim()}\n\n${sourceDesc.trim()}`;
    const hostFs = ctx.host.system?.fs;
    if (!hostFs) {
        throw new Error(t('Host filesystem not available'));
    }

    const platform = ctx.host.system?.platform;
    const storageDir = getSquashStorageDir(ctx.repo.rootUri.fsPath, hostFs.tempDir);
    const squashMsgPath = pathJoin([storageDir, 'SQUASH_MSG'], platform);
    await hostFs.mkdir(storageDir, { recursive: true });

    const instructions = [
        `JJ: ${t('Please enter the commit message for your changes.')}`,
        `JJ: ${t('Lines starting with "JJ:" will be ignored.')}`,
        `JJ: ${t('When finished, save this file to complete the squash, or click the checkmark button in the editor title.')}`,
    ].join('\n');
    const content = `${combined}\n\n${instructions}`;

    const metaPath = pathJoin([storageDir, 'SQUASH_META.json'], platform);
    const meta: SquashMeta = {
        revision,
        parentRev,
        workspaceRoot: ctx.repo.rootUri.fsPath,
    };

    try {
        await hostFs.writeTextFile(squashMsgPath, content);
        await hostFs.writeTextFile(metaPath, JSON.stringify(meta));
        await ctx.host.nav.openFile(Uri.file(squashMsgPath));
    } catch (e: unknown) {
        await hostFs.unlink(metaPath).catch(() => {});
        await hostFs.unlink(squashMsgPath).catch(() => {});
        throw e;
    }
}

export interface CompleteSquashRevisionPayload {
    message?: string;
}

export async function completeSquashRevisionCommand(
    ctx: CommandContext,
    payload?: CompleteSquashRevisionPayload,
): Promise<void> {
    const hostFs = ctx.host.system?.fs;
    if (!hostFs) {
        throw new Error(t('Host filesystem not available'));
    }

    const platform = ctx.host.system?.platform;
    const normRoot = toFsComparisonKey(ctx.repo.rootUri.fsPath, platform);
    const storageDir = getSquashStorageDir(ctx.repo.rootUri.fsPath, hostFs.tempDir);
    const metaPath = pathJoin([storageDir, 'SQUASH_META.json'], platform);
    const msgPath = pathJoin([storageDir, 'SQUASH_MSG'], platform);
    const msgUri = Uri.file(msgPath);

    if (inProgressCompletions.has(normRoot)) {
        return;
    }

    inProgressCompletions.add(normRoot);
    let foreignSquashMetadata = false;

    try {
        const metaContent = await hostFs.readTextFile(metaPath);
        const parsed = JSON.parse(metaContent);
        const validation = SquashMetaSchema.safeParse(parsed);
        if (!validation.success) {
            throw new Error(t('Invalid squash metadata.'));
        }
        const { revision, parentRev, workspaceRoot } = validation.data;
        if (
            workspaceRoot !== undefined &&
            toFsComparisonKey(workspaceRoot, ctx.host.system?.platform) !==
                toFsComparisonKey(ctx.repo.rootUri.fsPath, ctx.host.system?.platform)
        ) {
            foreignSquashMetadata = true;
            throw new Error(t('Invalid squash metadata.'));
        }

        await ctx.host.documents.saveIfDirty(msgUri);

        let rawMessage = payload?.message;
        if (!rawMessage || rawMessage.trim().length === 0) {
            rawMessage =
                ctx.host.documents.getOpenDocumentText(msgUri) ?? (await hostFs.readTextFile(msgPath).catch(() => ''));
        }

        const finalMessage = rawMessage
            .split('\n')
            .filter((line) => !line.startsWith('JJ:'))
            .join('\n')
            .trim();

        if (finalMessage.length === 0) {
            void ctx.host.ui.showWarning(t('Squash message is empty. Aborting.'));
            return;
        }

        await ctx.host.ui.withProgress(t('Squashing revision...'), () =>
            ctx.repo.jj.squashRevision({ revision, intoRevision: parentRev, message: finalMessage }),
        );

        await ctx.repo.refresh({ reason: 'after complete squash revision' });
        void ctx.host.ui.showInformation(t('Squash completed.'));
    } catch (e: unknown) {
        if (e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT') {
            await showJjError(ctx.host.ui, e, t('No pending squash operation found.'), ctx.repo.jj, ctx.log);
        } else {
            await showJjError(ctx.host.ui, e, t('Failed to complete squash revision.'), ctx.repo.jj, ctx.log);
        }
    } finally {
        if (!foreignSquashMetadata) {
            await hostFs.unlink(metaPath).catch(() => {});
            await hostFs.unlink(msgPath).catch(() => {});
            await ctx.host.nav.closeTab(msgUri);
        }
        inProgressCompletions.delete(normRoot);
    }
}
