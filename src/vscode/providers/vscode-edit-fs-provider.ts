/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import { type EditFsInvalidateOptions, type JjEditFsService, parseEditUri } from '../../core/jj-edit-fs-service';
import type { JjRepository } from '../../core/jj-repository';
import { t } from '../../core/l10n';
import { Uri } from '../../core/uri-utils';
import { getErrorMessage } from '../../utils/error-utils';

export { parseEditUri };

/**
 * Thin VS Code FileSystemProvider adapting JjEditFsService to the VS Code FileSystemProvider API.
 */
export class VsCodeEditFsProvider implements vscode.FileSystemProvider, vscode.Disposable {
    private readonly _onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile: vscode.Event<vscode.FileChangeEvent[]> = this._onDidChangeFile.event;
    private readonly _disposables: vscode.Disposable[] = [];

    constructor(public readonly service: JjEditFsService) {
        this._disposables.push(
            this.service.onDidChangeFile((uris) => {
                const events: vscode.FileChangeEvent[] = uris.map((uri) => ({
                    type: vscode.FileChangeType.Changed,
                    uri: vscode.Uri.parse(uri.toString()),
                }));
                this._onDidChangeFile.fire(events);
            }),
        );
    }

    get onDidWrite(): ((repo: JjRepository) => void) | undefined {
        return this.service.onDidWrite;
    }

    set onDidWrite(handler: ((repo: JjRepository) => void) | undefined) {
        this.service.onDidWrite = handler;
    }

    watch(
        uri: vscode.Uri,
        _options?: { readonly recursive: boolean; readonly excludes: readonly string[] },
    ): vscode.Disposable {
        const disposable = this.service.watch(Uri.parse(uri.toString()));
        return new vscode.Disposable(() => disposable.dispose());
    }

    invalidateCache(options?: EditFsInvalidateOptions): void {
        this.service.invalidateCache(options);
    }

    stat(uri: vscode.Uri): vscode.FileStat {
        const s = this.service.stat(Uri.parse(uri.toString()));
        return {
            type: vscode.FileType.File,
            ctime: s.ctime,
            mtime: s.mtime,
            size: s.size,
        };
    }

    async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        try {
            return await this.service.readFile(Uri.parse(uri.toString()));
        } catch (e: unknown) {
            throw vscode.FileSystemError.Unavailable(getErrorMessage(e));
        }
    }

    async writeFile(
        uri: vscode.Uri,
        content: Uint8Array,
        _options?: { readonly create: boolean; readonly overwrite: boolean },
    ): Promise<void> {
        try {
            await this.service.writeFile(Uri.parse(uri.toString()), content);
        } catch (e: unknown) {
            throw vscode.FileSystemError.Unavailable(getErrorMessage(e));
        }
    }

    readDirectory(): [string, vscode.FileType][] {
        throw vscode.FileSystemError.NoPermissions(t('jj-edit is file-only'));
    }

    createDirectory(): void {
        throw vscode.FileSystemError.NoPermissions(t('jj-edit is file-only'));
    }

    delete(): void {
        throw vscode.FileSystemError.NoPermissions(t('jj-edit does not support delete'));
    }

    rename(): void {
        throw vscode.FileSystemError.NoPermissions(t('jj-edit does not support rename'));
    }

    dispose(): void {
        this.service.dispose();
        this._onDidChangeFile.dispose();
        for (const d of this._disposables) {
            d.dispose();
        }
        this._disposables.length = 0;
    }
}
