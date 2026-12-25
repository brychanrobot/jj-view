/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import * as vscode from 'vscode';
import { extractFileUri } from '../../core/commands/command-utils';
import type { ToggleDiffEditablePayload } from '../../core/commands/toggle-diff-editable';
import { Uri } from '../../core/uri-utils';
import { getActiveDocumentUriFromWindow, getNonCellActiveTextEditorUri, isDiffTabInput } from './payload-helpers';

function toCoreUri(uri: Pick<Uri, 'scheme' | 'authority' | 'path' | 'query' | 'fragment'>): Uri {
    return Uri.from({
        scheme: uri.scheme,
        authority: uri.authority,
        path: uri.path,
        query: uri.query,
        fragment: uri.fragment,
    });
}

export function createToggleDiffEditablePayload(args: unknown[]): ToggleDiffEditablePayload {
    const rawExplicit = extractFileUri(args);
    const explicitUri = rawExplicit ? toCoreUri(rawExplicit) : undefined;
    const activeTab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
    if (activeTab && isDiffTabInput(activeTab.input)) {
        const leftUri = toCoreUri(activeTab.input.original);
        const rightUri = toCoreUri(activeTab.input.modified);
        // Focused notebook cells return undefined so Command Palette toggles intentionally target
        // the modified (right) notebook pane rather than failing on a vscode-notebook-cell URI.
        const rawActiveEditor = getNonCellActiveTextEditorUri();
        const activeOrExplicit = explicitUri ?? (rawActiveEditor ? toCoreUri(rawActiveEditor) : undefined);
        const activeStr = activeOrExplicit?.toString();
        if (!activeStr || activeStr === rightUri.toString()) {
            return {
                leftUri,
                rightUri,
                resourceUri: explicitUri ?? rightUri,
                title: activeTab.label,
            };
        }
    }

    const rawFallback = getNonCellActiveTextEditorUri() ?? getActiveDocumentUriFromWindow();
    const resourceUri = explicitUri ?? (rawFallback ? toCoreUri(rawFallback) : undefined);
    return { resourceUri };
}
