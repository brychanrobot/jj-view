/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import { extractFileUri, extractRevision, isLineChangeArray, type LineChange } from '../../core/commands/command-utils';
import type { Uri } from '../../core/uri-utils';

export interface FileAndRevisionPayload {
    fileUri?: Uri;
    revision?: string;
}

export type { LineChange };
export { isLineChangeArray };

export function isTabInputText(input: unknown): input is vscode.TabInputText {
    return (
        'TabInputText' in vscode && typeof vscode.TabInputText === 'function' && input instanceof vscode.TabInputText
    );
}

export function isTabInputCustom(input: unknown): input is vscode.TabInputCustom {
    return (
        'TabInputCustom' in vscode &&
        typeof vscode.TabInputCustom === 'function' &&
        input instanceof vscode.TabInputCustom
    );
}

export function isTabInputNotebook(input: unknown): input is vscode.TabInputNotebook {
    return (
        'TabInputNotebook' in vscode &&
        typeof vscode.TabInputNotebook === 'function' &&
        input instanceof vscode.TabInputNotebook
    );
}

export function isTabInputTextDiff(input: unknown): input is vscode.TabInputTextDiff {
    return (
        'TabInputTextDiff' in vscode &&
        typeof vscode.TabInputTextDiff === 'function' &&
        input instanceof vscode.TabInputTextDiff
    );
}

export function isTabInputNotebookDiff(input: unknown): input is vscode.TabInputNotebookDiff {
    return (
        'TabInputNotebookDiff' in vscode &&
        typeof vscode.TabInputNotebookDiff === 'function' &&
        input instanceof vscode.TabInputNotebookDiff
    );
}

export function isDiffTabInput(input: unknown): input is vscode.TabInputTextDiff | vscode.TabInputNotebookDiff {
    return isTabInputTextDiff(input) || isTabInputNotebookDiff(input);
}

/**
 * Returns the active text editor document URI only when it is not a `vscode-notebook-cell://` cell document.
 */
export function getNonCellActiveTextEditorUri(): Uri | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (!uri || uri.scheme === 'vscode-notebook-cell') {
        return undefined;
    }
    return uri;
}

/**
 * Extracts the document/modified URI represented by a VS Code tab input.
 */
export function getUriFromTab(tab: vscode.Tab): Uri | undefined {
    const { input } = tab;
    if (isTabInputText(input) || isTabInputCustom(input) || isTabInputNotebook(input)) {
        return input.uri;
    }
    if (isDiffTabInput(input)) {
        return input.modified;
    }
    return undefined;
}

/**
 * Resolves the active window document URI, checking the active tab, then active notebook editor,
 * before falling back to a non-cell activeTextEditor document URI.
 */
export function getActiveDocumentUriFromWindow(): Uri | undefined {
    const activeTab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
    if (activeTab) {
        const tabUri = getUriFromTab(activeTab);
        if (tabUri) {
            return tabUri;
        }
    }
    const activeNotebookUri = vscode.window.activeNotebookEditor?.notebook?.uri;
    if (activeNotebookUri) {
        return activeNotebookUri;
    }
    return getNonCellActiveTextEditorUri();
}

/**
 * Extracts a file URI (falling back to the active tab or text editor document) and an optional revision.
 */
export function extractFileUriAndRevision(args: unknown[]): FileAndRevisionPayload {
    const fileUri = extractFileUri(args) ?? getActiveDocumentUriFromWindow();
    const revision = extractRevision(args);
    return { fileUri, revision };
}

/**
 * Extracts an active resource URI (falling back to the active tab or text editor document).
 */
export function extractActiveResourceUri(args: unknown[]): { resourceUri?: Uri } {
    const resourceUri = extractFileUri(args) ?? getActiveDocumentUriFromWindow();
    return { resourceUri };
}
