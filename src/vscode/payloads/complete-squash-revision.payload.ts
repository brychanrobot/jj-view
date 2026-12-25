/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import * as vscode from 'vscode';
import type { CompleteSquashRevisionPayload } from '../../core/commands/squash-revision';
import { pathJoin, toFsComparisonKey } from '../../core/path-utils';
import { getSquashStorageDir } from '../../core/squash-storage';
import type { VsCodeScmProvider } from '../providers/vscode-scm-provider';

export function createCompleteSquashRevisionPayload(
    args: unknown[],
    scmProvider?: VsCodeScmProvider,
): CompleteSquashRevisionPayload {
    if (typeof args[0] === 'string') {
        return { message: args[0] };
    }

    if (scmProvider) {
        const platform = scmProvider.repo.jj?.system?.platform;
        const tempDir = scmProvider.repo.jj?.system?.fs?.tempDir;
        const storageDir = getSquashStorageDir(scmProvider.repo.rootUri.fsPath, tempDir);
        const msgPath = pathJoin([storageDir, 'SQUASH_MSG'], platform);
        const targetKey = toFsComparisonKey(msgPath, platform);
        const doc = vscode.workspace.textDocuments.find(
            (d) => d.uri.scheme === 'file' && toFsComparisonKey(d.uri.fsPath, platform) === targetKey,
        );
        if (doc) {
            return { message: doc.getText() };
        }
    }

    return {};
}
