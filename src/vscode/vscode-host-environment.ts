/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import * as vscode from 'vscode';
import { type Event, EventEmitter } from '../core/host/events';
import type {
    HostAuth,
    HostAuthSession,
    HostCommands,
    HostConfig,
    HostConfigurationChangeEvent,
    HostDiffTab,
    HostDisposable,
    HostDocuments,
    HostEnvironment,
    HostExtensions,
    HostHttp,
    HostNavigation,
    HostOpenOptions,
    HostSecrets,
    HostSecretsChangeEvent,
    HostStorage,
    HostStorageChangeEvent,
    HostUi,
    HostViews,
    HostWorkspace,
    HostWorkspaceFolder,
    HostWorkspaceFoldersChangeEvent,
    MultiDiffResource,
} from '../core/host/host-environment';
import type { HostSystem } from '../core/host/host-system';
import { NodeHostSystem } from '../core/host/node-host-system';
import { t } from '../core/l10n';
import { toFsComparisonKey } from '../core/path-utils';
import { createCommitDetailsUri, getFsPathFromUri, getUriParams, toFileUri, type Uri } from '../core/uri-utils';
import { formatCommitTitle } from '../utils/jj-utils';
import { NodeHostHttp } from '../utils/node-host-http';
import type { LoggerChannel } from '../utils/output-channel';
import { getJjViewConfig } from './config-utils';
import {
    getActiveDocumentUriFromWindow,
    getUriFromTab,
    isDiffTabInput,
    isTabInputNotebook,
    isTabInputText,
} from './payloads/payload-helpers';

export class VsCodeHostUi implements HostUi {
    async showInputBox(options?: {
        prompt?: string;
        value?: string;
        placeHolder?: string;
        validateInput?: (value: string) => string | null | undefined | Promise<string | null | undefined>;
    }): Promise<string | undefined> {
        return await vscode.window.showInputBox(options);
    }

    async showQuickPick<T extends { label: string; value?: unknown }>(
        items: T[],
        options?: {
            placeHolder?: string;
            title?: string;
            matchOnDescription?: boolean;
            matchOnDetail?: boolean;
            acceptCustomValue?: boolean;
            onDidChangeActive?: (items: readonly T[]) => void;
            onDidChangeValue?: (value: string) => void;
        },
    ): Promise<T | undefined> {
        const quickPick = vscode.window.createQuickPick<T & vscode.QuickPickItem>();
        quickPick.items = items as (T & vscode.QuickPickItem)[];
        if (options?.placeHolder) {
            quickPick.placeholder = options.placeHolder;
        }
        if (options?.title) {
            quickPick.title = options.title;
        }
        if (options?.matchOnDescription !== undefined) {
            quickPick.matchOnDescription = options.matchOnDescription;
        }
        if (options?.matchOnDetail !== undefined) {
            quickPick.matchOnDetail = options.matchOnDetail;
        }
        quickPick.ignoreFocusOut = true;

        return new Promise<T | undefined>((resolve) => {
            const disposables: vscode.Disposable[] = [];
            let isResolved = false;
            const complete = (value: T | undefined) => {
                if (isResolved) {
                    return;
                }
                isResolved = true;
                for (const d of disposables) {
                    d.dispose();
                }
                quickPick.dispose();
                resolve(value);
            };

            if (options?.onDidChangeActive) {
                disposables.push(
                    quickPick.onDidChangeActive((activeItems) => {
                        options.onDidChangeActive?.(activeItems);
                    }),
                );
            }

            if (options?.onDidChangeValue) {
                disposables.push(
                    quickPick.onDidChangeValue((value) => {
                        options.onDidChangeValue?.(value);
                    }),
                );
            }

            disposables.push(
                quickPick.onDidAccept(() => {
                    const selected = quickPick.selectedItems[0] ?? quickPick.activeItems[0];
                    if (selected) {
                        complete(selected);
                    } else if (options?.acceptCustomValue && quickPick.value.trim().length > 0) {
                        const custom = quickPick.value.trim();
                        const customItem = Object.assign({} as T, { label: custom, value: custom, detail: custom });
                        complete(customItem);
                    } else {
                        complete(undefined);
                    }
                }),
                quickPick.onDidHide(() => {
                    complete(undefined);
                }),
            );
            quickPick.show();
        });
    }

    async showMultiQuickPick<T extends { label: string; value?: unknown }>(
        items: T[],
        options?: { placeHolder?: string },
    ): Promise<T[] | undefined> {
        return await vscode.window.showQuickPick(items, { ...options, canPickMany: true });
    }

    async showInformation(message: string, ...actions: string[]): Promise<string | undefined> {
        if (actions.length === 0) {
            void vscode.window.showInformationMessage(message);
            return undefined;
        }
        return await vscode.window.showInformationMessage(message, ...actions);
    }

    async showWarning(message: string, ...actions: string[]): Promise<string | undefined> {
        return await vscode.window.showWarningMessage(message, ...actions);
    }

    async showModalWarning(message: string, ...actions: string[]): Promise<string | undefined> {
        return await vscode.window.showWarningMessage(message, { modal: true }, ...actions);
    }

    async showErrorMessage(message: string, ...actions: string[]): Promise<string | undefined> {
        if (actions.length === 0) {
            void vscode.window.showErrorMessage(message);
            return undefined;
        }
        return await vscode.window.showErrorMessage(message, ...actions);
    }

    async withProgress<T>(title: string, task: () => Promise<T>): Promise<T> {
        let taskCompleted = false;
        let progressComplete: (() => void) | undefined;

        const timer = setTimeout(() => {
            if (taskCompleted) {
                return;
            }
            void vscode.window
                .withProgress(
                    {
                        location: vscode.ProgressLocation.Notification,
                        title,
                        cancellable: false,
                    },
                    () =>
                        new Promise<void>((resolve) => {
                            progressComplete = resolve;
                            if (taskCompleted) {
                                resolve();
                            }
                        }),
                )
                .then(undefined, () => {});
        }, 100);

        try {
            return await task();
        } finally {
            taskCompleted = true;
            clearTimeout(timer);
            if (progressComplete) {
                progressComplete();
            }
        }
    }

    setStatusBarMessage(message: string, timeoutMs?: number): void {
        if (timeoutMs !== undefined) {
            vscode.window.setStatusBarMessage(message, timeoutMs);
        } else {
            vscode.window.setStatusBarMessage(message);
        }
    }

    get isActive(): boolean {
        return vscode.window.state.active;
    }

    get isFocused(): boolean {
        return this.isActive;
    }

    readonly onDidChangeActive: Event<boolean> = (listener, thisArgs, disposables) => {
        const disposable = vscode.window.onDidChangeWindowState((state) => {
            listener.call(thisArgs, state.active);
        });
        if (disposables) {
            disposables.push(disposable);
        }
        return disposable;
    };

    readonly onDidChangeFocus: Event<boolean> = this.onDidChangeActive;
}

function lookupKeyInConfig(data: unknown, key: string): unknown {
    if (!data || typeof data !== 'object') {
        return undefined;
    }
    const record = data as Record<string, unknown>;
    const norm = key.startsWith('jj-view.') ? key.slice('jj-view.'.length) : key;

    if (`jj-view.${norm}` in record) {
        return record[`jj-view.${norm}`];
    }
    if (key in record) {
        return record[key];
    }
    if (norm in record) {
        return record[norm];
    }

    const parts = norm.split('.');
    let current: unknown = record;
    let found = true;
    for (const part of parts) {
        if (current && typeof current === 'object' && part in current) {
            current = (current as Record<string, unknown>)[part];
        } else {
            found = false;
            break;
        }
    }
    if (found && current !== undefined) {
        return current;
    }

    if ('jj-view' in record && typeof record['jj-view'] === 'object' && record['jj-view'] !== null) {
        let nested: unknown = record['jj-view'];
        let nestedFound = true;
        for (const part of parts) {
            if (nested && typeof nested === 'object' && part in nested) {
                nested = (nested as Record<string, unknown>)[part];
            } else {
                nestedFound = false;
                break;
            }
        }
        if (nestedFound && nested !== undefined) {
            return nested;
        }
    }

    return undefined;
}

export class VsCodeHostConfig implements HostConfig {
    readonly onDidChangeConfiguration: Event<HostConfigurationChangeEvent> = (listener, thisArgs, disposables) => {
        const disposable = vscode.workspace.onDidChangeConfiguration((e) => {
            listener.call(thisArgs, {
                affectsConfiguration: (section: string) => e.affectsConfiguration(section),
            });
        });
        if (disposables) {
            disposables.push(disposable);
        }
        return disposable;
    };

    get<T>(key: string): T | undefined;
    get<T>(key: string, defaultValue: T): T;
    get<T>(key: string, defaultValue?: T): T | undefined {
        const normalizedKey = key.startsWith('jj-view.') ? key.slice('jj-view.'.length) : key;
        const allowWorkspaceOverride = normalizedKey !== 'codeForge.adapterCommand';

        // 1. Workspace .jj-view/config.json (if a workspace folder is open and the file exists)
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (allowWorkspaceOverride && workspaceFolders && workspaceFolders.length > 0) {
            for (const folder of workspaceFolders) {
                const wsConfigPath = path.join(folder.uri.fsPath, '.jj-view', 'config.json');
                if (fs.existsSync(wsConfigPath)) {
                    try {
                        const content = fs.readFileSync(wsConfigPath, 'utf8');
                        const parsed: unknown = parseJsonc(content);
                        const val = lookupKeyInConfig(parsed, normalizedKey);
                        if (val !== undefined) {
                            return val as T;
                        }
                    } catch {
                        // ignore malformed config files
                    }
                }
            }
        }

        // 2. Workspace VS Code configuration
        const config = vscode.workspace.getConfiguration('jj-view');
        const inspected = typeof config.inspect === 'function' ? config.inspect<T>(normalizedKey) : undefined;
        if (allowWorkspaceOverride && inspected?.workspaceValue !== undefined) {
            return inspected.workspaceValue;
        }

        // 3. Standalone user config ~/.config/jj-view/config.json
        let userConfigPath: string | undefined;
        if (process.platform === 'win32') {
            const appData = process.env.APPDATA || (os.homedir() ? path.join(os.homedir(), 'AppData', 'Roaming') : '');
            userConfigPath = appData ? path.join(appData, 'jj-view', 'config.json') : undefined;
        } else {
            const configHome = process.env.XDG_CONFIG_HOME || (os.homedir() ? path.join(os.homedir(), '.config') : '');
            userConfigPath = configHome ? path.join(configHome, 'jj-view', 'config.json') : undefined;
        }
        if (userConfigPath && fs.existsSync(userConfigPath)) {
            try {
                const content = fs.readFileSync(userConfigPath, 'utf8');
                const parsed: unknown = parseJsonc(content);
                const val = lookupKeyInConfig(parsed, normalizedKey);
                if (val !== undefined) {
                    return val as T;
                }
            } catch {
                // ignore malformed user config
            }
        }

        // 4. Global VS Code configuration
        const globalVal = getJjViewConfig<T>(normalizedKey, defaultValue);
        if (globalVal !== undefined) {
            return globalVal;
        }
        return defaultValue;
    }

    async update<T>(key: string, value: T, scope: 'user' | 'workspace' = 'user'): Promise<void> {
        const normalizedKey = key.startsWith('jj-view.') ? key.slice('jj-view.'.length) : key;
        const target = scope === 'workspace' ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        await vscode.workspace.getConfiguration('jj-view').update(normalizedKey, value, target);
    }
}

export class VsCodeHostNavigation implements HostNavigation {
    async openDiff(leftUri: Uri, rightUri: Uri, title: string, options?: HostOpenOptions): Promise<void> {
        await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title, {
            preview: options?.preview,
            viewColumn: options?.beside ? vscode.ViewColumn.Beside : undefined,
            preserveFocus: options?.preserveFocus,
        });
    }

    async openMultiDiff(title: string, resources: MultiDiffResource[], _options?: HostOpenOptions): Promise<void> {
        // vscode.changes expects 3-tuples of [labelUri, originalUri, modifiedUri].
        // Pass undefined for the absent side of added/deleted entries so VS Code's
        // multi-diff header and Toggle Files sidebar derive A/D instead of M.
        // vscode.changes has no separate 'C' status, so renamed and copied both
        // pass distinct-path pairs (rendered as R).
        const changes: Array<[Uri, Uri | undefined, Uri | undefined]> = resources.map((r) => {
            if (r.status === 'added') {
                return [r.rightUri, undefined, r.rightUri];
            }
            if (r.status === 'deleted') {
                return [r.leftUri, r.leftUri, undefined];
            }
            return [r.rightUri, r.leftUri, r.rightUri];
        });
        await vscode.commands.executeCommand('vscode.changes', title, changes);
    }

    async openMergeEditor(resourceUri: Uri): Promise<void> {
        const fsPath = getFsPathFromUri(resourceUri);
        const encodedPath = encodeURIComponent(fsPath);
        const params = getUriParams(resourceUri);
        const root = params.get('root') || params.get('repoRoot');
        const rootParam = root ? `&root=${encodeURIComponent(root)}` : '';
        const relativePath = vscode.workspace.asRelativePath(toFileUri(resourceUri));
        const virtualPath = path.posix.join('/', relativePath);

        const baseUri = resourceUri.with({
            scheme: 'jj-merge-output',
            authority: 'jj-merge',
            path: virtualPath,
            query: '',
            fragment: `path=${encodedPath}&part=base${rootParam}`,
        });
        const leftUri = resourceUri.with({
            scheme: 'jj-merge-output',
            authority: 'jj-merge',
            path: virtualPath,
            query: '',
            fragment: `path=${encodedPath}&part=left${rootParam}`,
        });
        const rightUri = resourceUri.with({
            scheme: 'jj-merge-output',
            authority: 'jj-merge',
            path: virtualPath,
            query: '',
            fragment: `path=${encodedPath}&part=right${rootParam}`,
        });
        const outputUri = toFileUri(resourceUri);
        const args = {
            base: baseUri,
            input1: { uri: leftUri, title: t('Side 1') },
            input2: { uri: rightUri, title: t('Side 2') },
            output: outputUri,
        };
        await vscode.commands.executeCommand('_open.mergeEditor', args);
    }

    async openCommitDetails(
        repoRoot: Uri,
        changeId: string,
        shortestChangeId?: string,
        isDivergent?: boolean,
        changeIdOffset?: number,
        options?: HostOpenOptions,
    ): Promise<void> {
        const minLength = getJjViewConfig<number>('minChangeIdLength', 1) ?? 1;
        const title = formatCommitTitle(
            {
                change_id: changeId,
                change_id_shortest: shortestChangeId,
                is_divergent: isDivergent,
                change_id_offset: changeIdOffset,
            },
            minLength,
        );

        const uri = createCommitDetailsUri({
            repoRoot: repoRoot.fsPath,
            changeId,
            title,
        });

        let targetViewColumn = vscode.ViewColumn.Active;
        for (const tabGroup of vscode.window.tabGroups?.all ?? []) {
            const hasCommitDetails = tabGroup.tabs.some(
                (tab) =>
                    tab.input instanceof vscode.TabInputCustom && tab.input.viewType === 'jj-view.commitDetailsEditor',
            );
            if (hasCommitDetails) {
                targetViewColumn = tabGroup.viewColumn;
                break;
            }
        }

        await vscode.commands.executeCommand('vscode.openWith', uri, 'jj-view.commitDetailsEditor', {
            preview: options?.preview ?? true,
            preserveFocus: true,
            viewColumn: targetViewColumn,
        });
    }

    async openFile(uri: Uri, options?: HostOpenOptions): Promise<void> {
        await vscode.commands.executeCommand('vscode.open', uri, {
            preview: options?.preview,
            viewColumn: options?.beside ? vscode.ViewColumn.Beside : undefined,
            preserveFocus: options?.preserveFocus,
        });
    }

    async openFolder(folderUri: Uri, forceNewWindow?: boolean): Promise<void> {
        await vscode.commands.executeCommand('vscode.openFolder', folderUri, { forceNewWindow });
    }

    async openExternal(target: Uri): Promise<void> {
        await vscode.env.openExternal(vscode.Uri.parse(target.toString()));
    }

    async copyToClipboard(text: string): Promise<void> {
        await vscode.env.clipboard.writeText(text);
    }

    async openSettings(settingId?: string): Promise<void> {
        await vscode.commands.executeCommand('workbench.action.openSettings', settingId);
    }

    async focusScmInput(): Promise<void> {
        await vscode.commands.executeCommand('workbench.view.scm');
        await vscode.commands.executeCommand('list.focusFirst');
        await vscode.commands.executeCommand('list.select');
    }

    async closeTab(uri: Uri): Promise<void> {
        await closeTabsForUri(uri);
    }

    private _highlightDelegate?: (repoRoot: Uri, changeId: string | undefined) => void;

    public setHighlightDelegate(delegate?: (repoRoot: Uri, changeId: string | undefined) => void): void {
        this._highlightDelegate = delegate;
    }

    highlightCommit(repoRoot: Uri, changeId: string | undefined): void {
        this._highlightDelegate?.(repoRoot, changeId);
    }
}

function isUriMatchForTab(tabUri: Uri, targetUri: Uri): boolean {
    if (targetUri.scheme === 'file') {
        return (
            tabUri.scheme === 'file' &&
            toFsComparisonKey(tabUri.fsPath, process.platform) === toFsComparisonKey(targetUri.fsPath, process.platform)
        );
    }
    return tabUri.toString() === targetUri.toString();
}

export async function closeTabsForUri(uri: Uri): Promise<void> {
    const tabGroups = vscode.window.tabGroups?.all;
    if (!tabGroups) {
        return;
    }
    const tabs = tabGroups.flatMap((g) => g.tabs);
    const matchingTabs = tabs.filter((t) => {
        if (isTabInputText(t.input) || isTabInputNotebook(t.input)) {
            return isUriMatchForTab(t.input.uri, uri);
        }
        if (isDiffTabInput(t.input)) {
            return isUriMatchForTab(t.input.modified, uri) || isUriMatchForTab(t.input.original, uri);
        }
        return false;
    });
    for (const tab of matchingTabs) {
        await vscode.window.tabGroups.close(tab);
    }
}

export class VsCodeHostDocuments implements HostDocuments, HostDisposable {
    private readonly _onDidChangeActiveDocumentEmitter = new EventEmitter<Uri | undefined>();
    readonly onDidChangeActiveDocument: Event<Uri | undefined> = this._onDidChangeActiveDocumentEmitter.event;
    private readonly _disposables: vscode.Disposable[] = [];

    readonly onDidSaveDocument: Event<Uri> = (listener, thisArgs, disposables) => {
        const textDisposable = vscode.workspace.onDidSaveTextDocument((doc) => {
            listener.call(thisArgs, doc.uri);
        });
        const notebookDisposable = vscode.workspace.onDidSaveNotebookDocument?.((doc) => {
            listener.call(thisArgs, doc.uri);
        });
        const composite: vscode.Disposable = {
            dispose: () => {
                textDisposable.dispose();
                notebookDisposable?.dispose();
            },
        };
        if (disposables) {
            disposables.push(composite);
        }
        return composite;
    };

    constructor() {
        const notify = () => {
            this._onDidChangeActiveDocumentEmitter.fire(this.getActiveDocumentUri());
        };
        const d1 = vscode.window.tabGroups?.onDidChangeTabs?.(notify);
        if (d1) {
            this._disposables.push(d1);
        }
        const d2 = vscode.window.tabGroups?.onDidChangeTabGroups?.(notify);
        if (d2) {
            this._disposables.push(d2);
        }
        const d3 = vscode.window.onDidChangeActiveTextEditor?.(notify);
        if (d3) {
            this._disposables.push(d3);
        }
        const d4 = vscode.window.onDidChangeActiveNotebookEditor?.(notify);
        if (d4) {
            this._disposables.push(d4);
        }
    }

    dispose(): void {
        this._onDidChangeActiveDocumentEmitter.dispose();
        for (const d of this._disposables) {
            d.dispose();
        }
        this._disposables.length = 0;
    }

    async readLineRangeText(uri: Uri, startLine1Based: number, endLine1Based: number): Promise<string> {
        if (startLine1Based <= 0 || endLine1Based <= 0 || endLine1Based < startLine1Based) {
            return '';
        }
        const doc = await vscode.workspace.openTextDocument(uri);
        if (startLine1Based > doc.lineCount) {
            return '';
        }
        const range = this.getSafeRange(doc, startLine1Based, endLine1Based);
        return doc.getText(range);
    }

    async replaceLineRangeAndSave(
        uri: Uri,
        lineRange: { startLine1Based: number; endLine1Based: number },
        replacementText: string,
    ): Promise<void> {
        const doc = await vscode.workspace.openTextDocument(uri);
        const isPureInsertion = lineRange.endLine1Based === 0 || lineRange.endLine1Based < lineRange.startLine1Based;
        const insertLine = Math.max(0, Math.min(lineRange.startLine1Based, doc.lineCount));
        const modifiedRange = isPureInsertion
            ? new vscode.Range(insertLine, 0, insertLine, 0)
            : this.getSafeRange(doc, lineRange.startLine1Based, lineRange.endLine1Based);

        const workspaceEdit = new vscode.WorkspaceEdit();
        workspaceEdit.replace(doc.uri, modifiedRange, replacementText);
        const applied = await vscode.workspace.applyEdit(workspaceEdit);
        if (!applied) {
            throw new Error(t('Failed to apply edit to {0}', uri.fsPath));
        }
        await doc.save();
    }

    private findOpenDocument(uri: Uri): vscode.TextDocument | undefined {
        const uriStr = uri.toString();
        return (
            vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr) ??
            (uri.scheme === 'file'
                ? vscode.workspace.textDocuments.find(
                      (d) =>
                          d.uri.scheme === 'file' &&
                          toFsComparisonKey(d.uri.fsPath, process.platform) ===
                              toFsComparisonKey(uri.fsPath, process.platform),
                  )
                : undefined)
        );
    }

    private findOpenNotebookDocument(uri: Uri): vscode.NotebookDocument | undefined {
        const notebooks = vscode.workspace.notebookDocuments;
        if (!Array.isArray(notebooks)) {
            return undefined;
        }
        const uriStr = uri.toString();
        return (
            notebooks.find((d) => d.uri.toString() === uriStr) ??
            (uri.scheme === 'file'
                ? notebooks.find(
                      (d) =>
                          d.uri.scheme === 'file' &&
                          toFsComparisonKey(d.uri.fsPath, process.platform) ===
                              toFsComparisonKey(uri.fsPath, process.platform),
                  )
                : undefined)
        );
    }

    async saveIfDirty(uri: Uri): Promise<void> {
        const doc = this.findOpenDocument(uri);
        if (doc?.isDirty) {
            await doc.save();
            return;
        }
        const notebook = this.findOpenNotebookDocument(uri);
        if (notebook?.isDirty) {
            await notebook.save();
        }
    }

    getOpenDocumentText(uri: Uri): string | undefined {
        return this.findOpenDocument(uri)?.getText();
    }

    getActiveDocumentUri(): Uri | undefined {
        return getActiveDocumentUriFromWindow();
    }

    getActiveDocumentSelections(): { startLine: number; endLine: number }[] | undefined {
        return vscode.window.activeTextEditor?.selections.map((s) => ({
            startLine: s.start.line,
            endLine: s.end.line,
        }));
    }

    getOpenDocumentUris(): Uri[] {
        const tabGroups = vscode.window.tabGroups?.all;
        if (!tabGroups) {
            return [];
        }
        return tabGroups
            .flatMap((group) => group.tabs)
            .map((tab) => getUriFromTab(tab))
            .filter((uri): uri is Uri => uri !== undefined);
    }

    getOpenDiffTabs(): HostDiffTab[] {
        const tabGroups = vscode.window.tabGroups?.all;
        if (!tabGroups) {
            return [];
        }
        return tabGroups
            .flatMap((group) => group.tabs)
            .filter((tab): tab is vscode.Tab & { input: vscode.TabInputTextDiff | vscode.TabInputNotebookDiff } =>
                isDiffTabInput(tab.input),
            )
            .map((tab) => ({
                originalUri: tab.input.original,
                modifiedUri: tab.input.modified,
                label: tab.label,
                close: async () => {
                    await vscode.window.tabGroups?.close(tab);
                },
            }));
    }

    private getSafeRange(doc: vscode.TextDocument, startLine1Based: number, endLine1Based: number): vscode.Range {
        const { lineCount } = doc;
        if (lineCount === 0) {
            return new vscode.Range(0, 0, 0, 0);
        }
        const startLine = Math.max(0, Math.min(startLine1Based - 1, lineCount - 1));
        const endLine = Math.max(0, Math.min(endLine1Based - 1, lineCount - 1));
        const startPos = new vscode.Position(startLine, 0);
        const endPos = doc.lineAt(endLine).rangeIncludingLineBreak.end;
        return new vscode.Range(startPos, endPos);
    }
}

export class VsCodeHostWorkspace implements HostWorkspace {
    get workspaceFolders(): readonly HostWorkspaceFolder[] | undefined {
        return vscode.workspace.workspaceFolders?.map((f) => ({
            uri: f.uri,
            name: f.name,
        }));
    }

    readonly onDidChangeWorkspaceFolders: Event<HostWorkspaceFoldersChangeEvent> = (
        listener,
        thisArgs,
        disposables,
    ) => {
        return vscode.workspace.onDidChangeWorkspaceFolders(
            (e) => {
                listener.call(thisArgs, {
                    added: e.added.map((f) => ({ uri: f.uri, name: f.name })),
                    removed: e.removed.map((f) => ({ uri: f.uri, name: f.name })),
                });
            },
            undefined,
            disposables,
        );
    };

    async findFiles(pattern: string, baseFolderUri?: Uri, maxResults?: number): Promise<Uri[]> {
        if (baseFolderUri) {
            const folder = vscode.workspace.getWorkspaceFolder(baseFolderUri) ?? baseFolderUri;
            const patternObj = new vscode.RelativePattern(folder, pattern);
            return (await vscode.workspace.findFiles(patternObj, null, maxResults)) as Uri[];
        }
        return (await vscode.workspace.findFiles(pattern, null, maxResults)) as Uri[];
    }
}

export class VsCodeHostStorage implements HostStorage {
    private readonly _onDidChange = new vscode.EventEmitter<HostStorageChangeEvent>();
    public readonly onDidChange: vscode.Event<HostStorageChangeEvent> = this._onDidChange.event;

    constructor(private readonly workspaceState?: vscode.Memento) {}

    async get<T>(key: string): Promise<T | undefined>;
    async get<T>(key: string, defaultValue: T): Promise<T>;
    async get<T>(key: string, defaultValue?: T): Promise<T | undefined> {
        return this.workspaceState?.get<T>(key, defaultValue as T) ?? defaultValue;
    }

    async update(key: string, value: unknown): Promise<void> {
        await this.workspaceState?.update(key, value);
        this._onDidChange.fire({ key });
    }

    dispose(): void {
        this._onDidChange.dispose();
    }
}

export class VsCodeHostSecrets implements HostSecrets {
    public readonly onDidChange?: vscode.Event<HostSecretsChangeEvent>;

    constructor(private readonly secrets?: vscode.SecretStorage) {
        this.onDidChange = secrets?.onDidChange;
    }

    async get(key: string): Promise<string | undefined> {
        return await this.secrets?.get(key);
    }

    async has(key: string): Promise<boolean> {
        const value = await this.secrets?.get(key);
        return value !== undefined && value !== '';
    }

    async store(key: string, value: string): Promise<void> {
        await this.secrets?.store(key, value);
    }

    async delete(key: string): Promise<void> {
        await this.secrets?.delete(key);
    }
}

export class VsCodeHostAuth implements HostAuth {
    public readonly supportsOAuth = true;

    async getSession(
        providerId: string,
        scopes: string[],
        options?: { silent?: boolean; createIfNone?: boolean; forceNewSession?: boolean },
    ): Promise<HostAuthSession | undefined> {
        return await vscode.authentication.getSession(providerId, scopes, options);
    }

    getProviderHost(providerId: string): string | undefined {
        if (providerId === 'github-enterprise') {
            const uri = vscode.workspace.getConfiguration('github-enterprise').get<string>('uri')?.trim();
            return uri || undefined;
        }
        return undefined;
    }
}

export class VsCodeHostExtensions implements HostExtensions {
    hasExtension(extensionId: string): boolean {
        return !!vscode.extensions.getExtension(extensionId);
    }

    async openExtensionSearch(extensionId: string): Promise<void> {
        await vscode.commands.executeCommand('workbench.extensions.search', extensionId);
    }
}

export class VsCodeHostCommands implements HostCommands {
    registerCommand<T extends (...args: never[]) => unknown>(commandId: string, callback: T): HostDisposable {
        return vscode.commands.registerCommand(commandId, callback);
    }

    async executeCommand<R = unknown>(commandId: string, ...args: unknown[]): Promise<R> {
        return (await vscode.commands.executeCommand(commandId, ...args)) as R;
    }

    async setContextKey(key: string, value: unknown): Promise<void> {
        await vscode.commands.executeCommand('setContext', key, value);
    }
}

export class VsCodeHostViews implements HostViews {
    registerWebviewViewProvider(viewId: string, provider: vscode.WebviewViewProvider): HostDisposable {
        return vscode.window.registerWebviewViewProvider(viewId, provider);
    }

    registerCustomEditorProvider(
        viewType: string,
        provider: vscode.CustomTextEditorProvider,
        options?: { webviewOptions?: vscode.WebviewPanelOptions; supportsMultipleEditorsPerDocument?: boolean },
    ): HostDisposable {
        return vscode.window.registerCustomEditorProvider(viewType, provider, options);
    }

    registerFileSystemProvider(
        scheme: string,
        provider: vscode.FileSystemProvider,
        options?: { isReadonly?: boolean },
    ): HostDisposable {
        return vscode.workspace.registerFileSystemProvider(scheme, provider, options);
    }

    registerFileDecorationProvider(provider: vscode.FileDecorationProvider): HostDisposable {
        return vscode.window.registerFileDecorationProvider(provider);
    }
}

export class VsCodeHostEnvironment implements HostEnvironment, HostDisposable {
    readonly ui: HostUi;
    readonly nav: HostNavigation;
    readonly config: HostConfig;
    readonly documents: HostDocuments;
    readonly storage: HostStorage;
    readonly secrets: HostSecrets;
    readonly auth: HostAuth;
    readonly http: HostHttp;
    readonly commands: HostCommands;
    readonly views: HostViews;
    readonly workspace: HostWorkspace;
    readonly extensions: HostExtensions;
    readonly system: HostSystem;

    constructor(options: {
        context: vscode.ExtensionContext;
        logger?: LoggerChannel;
    }) {
        this.ui = new VsCodeHostUi();
        this.nav = new VsCodeHostNavigation();
        this.config = new VsCodeHostConfig();
        this.documents = new VsCodeHostDocuments();
        this.storage = new VsCodeHostStorage(options.context.workspaceState);
        this.secrets = new VsCodeHostSecrets(options.context.secrets);
        this.auth = new VsCodeHostAuth();
        this.http = new NodeHostHttp(this.secrets, options.logger);
        this.commands = new VsCodeHostCommands();
        this.views = new VsCodeHostViews();
        this.workspace = new VsCodeHostWorkspace();
        this.extensions = new VsCodeHostExtensions();
        this.system = new NodeHostSystem();
    }

    dispose(): void {
        if ('dispose' in this.documents && typeof this.documents.dispose === 'function') {
            this.documents.dispose();
        }
        this.system.forge?.dispose?.();
    }
}
