/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import { extractRemoteFileUrlPayload, reviveUriLike } from '../../core/commands/command-utils';
import type { RemoteFileUrlPayload } from '../../core/commands/remote-file-url';
import type { Uri } from '../../core/uri-utils';
import { type RemoteLineRange, toOneBasedLineRange } from '../../utils/remote-url-utils';
import { getActiveDocumentUriFromWindow } from './payload-helpers';

function toOneBasedSelectionLineRange(sel: vscode.Selection): RemoteLineRange {
    const endLine = sel.end.line > sel.start.line && sel.end.character === 0 ? sel.end.line - 1 : sel.end.line;
    return toOneBasedLineRange({ startLine: sel.start.line, endLine });
}

function getActiveEditorSelectionForUri(uri: Uri): RemoteLineRange | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor?.document?.uri) {
        return undefined;
    }
    const editorUri = reviveUriLike(editor.document.uri);
    if (!editorUri || editorUri.toString() !== uri.toString()) {
        return undefined;
    }
    const sel = editor.selection;
    if (!sel) {
        return undefined;
    }
    return toOneBasedSelectionLineRange(sel);
}

/**
 * Builds a `RemoteFileUrlPayload` from VS Code command arguments across active editors,
 * editor line number context menus, Explorer context menus, SCM resource items, and Commit Details RPC calls.
 */
export function createRemoteFileUrlPayload(args: unknown[]): RemoteFileUrlPayload {
    const { hasExplicitSource, sourceKind, payload } = extractRemoteFileUrlPayload(args);
    if (hasExplicitSource) {
        if (sourceKind === 'lineNumber' && payload.fileUri && payload.lineRange) {
            const activeRange = getActiveEditorSelectionForUri(payload.fileUri);
            const clickedLine = payload.lineRange.startLine;
            if (
                activeRange &&
                activeRange.endLine !== undefined &&
                clickedLine >= activeRange.startLine &&
                clickedLine <= activeRange.endLine
            ) {
                return { ...payload, lineRange: activeRange };
            }
            return payload;
        }
        if (!payload.fileUri || payload.skipActiveSelection || payload.lineRange) {
            return payload;
        }
        const isExplorerContext = args.length >= 2 && Array.isArray(args[1]);
        if (isExplorerContext) {
            return { ...payload, skipActiveSelection: true };
        }
        return {
            ...payload,
            lineRange: getActiveEditorSelectionForUri(payload.fileUri),
            skipActiveSelection: false,
        };
    }

    // Command Palette / keybinding with no arguments: prefer focused non-cell activeTextEditor (handles split diff panes)
    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor?.document?.uri && activeEditor.document.uri.scheme !== 'vscode-notebook-cell') {
        const coreUri = reviveUriLike(activeEditor.document.uri);
        const lineRange = activeEditor.selection ? toOneBasedSelectionLineRange(activeEditor.selection) : undefined;
        return {
            fileUri: coreUri,
            lineRange,
        };
    }

    const fallbackUri = getActiveDocumentUriFromWindow();
    return {
        fileUri: fallbackUri ? reviveUriLike(fallbackUri) : undefined,
    };
}
