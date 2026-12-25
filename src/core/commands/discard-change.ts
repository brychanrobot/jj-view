/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { toFsComparisonKey } from '../path-utils';
import { getFsPathFromUri, getOriginalResourceUri, Uri } from '../uri-utils';

import { isLineChangeArray, type LineChange } from './command-utils';

export type { LineChange };
export { isLineChangeArray };

export interface DiscardChangePayload {
    uri?: Uri;
    changes?: unknown;
    index?: number;
}

const inFlightDiscards = new Set<string>();

function getDiscardGuardKey(uri: Uri, platform?: string): string {
    if (uri.scheme === 'file') {
        return `file:${toFsComparisonKey(getFsPathFromUri(uri, platform), platform)}`;
    }
    return uri.toString();
}

export async function discardChangeCommand(ctx: CommandContext, payload?: DiscardChangePayload): Promise<void> {
    const uri = payload?.uri;
    const changes = payload?.changes;
    const index = payload?.index;

    if (
        !uri ||
        !changes ||
        !isLineChangeArray(changes) ||
        index === undefined ||
        index < 0 ||
        index >= changes.length
    ) {
        return;
    }

    const change = changes[index];
    const guardKey = getDiscardGuardKey(uri, ctx.host.system?.platform);
    if (inFlightDiscards.has(guardKey)) {
        return;
    }
    inFlightDiscards.add(guardKey);

    try {
        try {
            const originalUri = getOriginalResourceUri(ctx.repo.rootUri.fsPath, uri);
            if (!originalUri || !Uri.isUri(originalUri)) {
                throw new Error(t('Could not determine original resource'));
            }

            let originalTextStr = '';
            if (change.originalEndLineNumber > 0 && change.originalEndLineNumber >= change.originalStartLineNumber) {
                originalTextStr = await ctx.host.documents.readLineRangeText(
                    originalUri,
                    change.originalStartLineNumber,
                    change.originalEndLineNumber,
                );
            }

            await ctx.host.documents.replaceLineRangeAndSave(
                uri,
                {
                    startLine1Based: change.modifiedStartLineNumber,
                    endLine1Based: change.modifiedEndLineNumber,
                },
                originalTextStr,
            );
        } finally {
            inFlightDiscards.delete(guardKey);
        }
    } catch (e: unknown) {
        await showJjError(ctx.host.ui, e, t('Failed to discard change'), ctx.repo.jj, ctx.log);
    }
}
