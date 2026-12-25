/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { HostPlatform } from './host/host-system';
import { ScmContextValue } from './jj-context-keys';
import type { JjStatusEntry } from './jj-types';
import { t } from './l10n';
import { normalizeRepoSeparators } from './path-utils';
import { createDiffUris, isWorkingCopyRevision, toFileUri, type Uri } from './uri-utils';

export interface ResourceCommand {
    command: string;
    title: string;
    arguments?: unknown[];
}

export interface ResourceDecorations {
    faded?: boolean;
    strikeThrough?: boolean;
}

export interface JjResourceState {
    resourceUri: Uri;
    relativePath?: string;
    command?: ResourceCommand;
    decorations?: ResourceDecorations;
    contextValue?: string;
    leftUri?: Uri;
    rightUri?: Uri;
    diffTitle?: string;
    revision: string;
    status?: JjStatusEntry['status'];
}

export function createJjResourceState(
    entry: JjStatusEntry,
    revision: string,
    root: string,
    options: {
        editable?: boolean;
        workingCopyChangeId?: string;
        squashable?: boolean;
        canSquashIntoAncestor?: boolean;
        multipleAncestors?: boolean;
        openDiffOnClick?: boolean;
        hasChild?: boolean;
        inConflictGroup?: boolean;
        mutableCommit?: boolean;
        platform?: HostPlatform | string;
    } = {},
): JjResourceState {
    const isCurrentWorkingCopy = isWorkingCopyRevision(revision, options.workingCopyChangeId);
    const { leftUri, rightUri, resourceUri } = createDiffUris(entry, revision, root, options);
    const canonicalPath = normalizeRepoSeparators(entry.path, options.platform);

    const openDiffOnClick = options.openDiffOnClick ?? true;
    const isDeleted = entry.status === 'deleted';

    const diffTitle = `${canonicalPath} (${isCurrentWorkingCopy ? t('Working Copy') : revision})`;

    const diffCommand: ResourceCommand = {
        command: 'vscode.diff',
        title: t('Open Changes'),
        arguments: [leftUri, rightUri, diffTitle],
    };

    const command: ResourceCommand =
        entry.conflicted && options.inConflictGroup
            ? {
                  command: 'jj-view.openMergeEditor',
                  title: t('Open 3-Way Merge'),
                  arguments: [{ resourceUri }],
              }
            : openDiffOnClick || isDeleted
              ? diffCommand
              : {
                    command: 'vscode.open',
                    title: t('Open File'),
                    arguments: [toFileUri(resourceUri, options.platform)],
                };

    const flags: string[] = [];

    const isExplicitlyImmutable = options.mutableCommit === false;
    if (!isExplicitlyImmutable) {
        flags.push(ScmContextValue.ResourceAllowRestore);
    }

    const isMutableCommit = options.mutableCommit ?? (isCurrentWorkingCopy || Boolean(options.editable));

    if (entry.conflicted && options.inConflictGroup) {
        flags.push(ScmContextValue.ResourceAllowOpenMergeEditor);
    } else {
        flags.push(ScmContextValue.ResourceAllowOpen);
        if (!isExplicitlyImmutable && options.squashable) {
            flags.push(ScmContextValue.ResourceAllowSquashIntoParent);
        }
        const allowSquashIntoAncestor =
            options.canSquashIntoAncestor ?? Boolean(options.squashable && options.multipleAncestors);
        if (!isExplicitlyImmutable && allowSquashIntoAncestor) {
            flags.push(ScmContextValue.ResourceAllowSquashIntoAncestor);
        }
        if (!isExplicitlyImmutable && (!isCurrentWorkingCopy || options.hasChild)) {
            flags.push(ScmContextValue.ResourceAllowSquashIntoChild);
        }
    }

    if (isMutableCommit) {
        flags.push(ScmContextValue.ResourceAllowSplit);
    }

    const contextValue = flags.join(' ');

    return {
        resourceUri,
        relativePath: canonicalPath,
        command,
        leftUri,
        rightUri,
        diffTitle,
        decorations: {
            faded: false,
            strikeThrough: entry.status === 'deleted',
        },
        contextValue,
        revision,
        status: entry.status,
    };
}
