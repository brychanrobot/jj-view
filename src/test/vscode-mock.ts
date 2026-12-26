/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { vi } from 'vitest';
import type * as vscode from 'vscode';

import { Uri } from '../core/uri-utils';

let activeTextEditorState: unknown;
let activeNotebookEditorState: unknown;

/**
 * Helper to set or reset vscode.window.activeTextEditor in tests without type casting.
 */
export function setActiveTextEditor(editor: Partial<vscode.TextEditor> | undefined): void {
    activeTextEditorState = editor;
}

/**
 * Helper to set or reset vscode.window.activeNotebookEditor in tests without type casting.
 */
export function setActiveNotebookEditor(editor: Partial<vscode.NotebookEditor> | undefined): void {
    activeNotebookEditorState = editor;
}

/**
 * Creates a base vscode mock with common properties. Override any property
 * by passing a partial object — properties are shallow-merged per namespace.
 *
 * Usage:
 *   vi.mock('vscode', () => createVscodeMock());
 *   vi.mock('vscode', () => createVscodeMock({ window: { showQuickPick: vi.fn() } }));
 */
export function createVscodeMock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    class Position {
        constructor(
            public line: number,
            public character: number,
        ) {}
    }

    class Range {
        public start: Position;
        public end: Position;
        constructor(startLine: number, startColumn: number, endLine: number, endColumn: number);
        constructor(start: Position, end: Position);
        constructor(arg1: number | Position, arg2: number | Position, arg3?: number, arg4?: number) {
            if (typeof arg1 === 'number') {
                this.start = new Position(arg1, arg2 as number);
                this.end = new Position(arg3 as number, arg4 as number);
            } else {
                this.start = arg1;
                this.end = arg2 as Position;
            }
        }
    }

    class Selection extends Range {
        public anchor: Position;
        public active: Position;
        constructor(anchorLine: number, anchorColumn: number, activeLine: number, activeColumn: number);
        constructor(anchor: Position, active: Position);
        constructor(arg1: number | Position, arg2: number | Position, arg3?: number, arg4?: number) {
            if (typeof arg1 === 'number') {
                super(arg1, arg2 as number, arg3 as number, arg4 as number);
                this.anchor = this.start;
                this.active = this.end;
            } else {
                super(arg1, arg2 as Position);
                this.anchor = this.start;
                this.active = this.end;
            }
        }
    }

    class Disposable {
        static from = vi.fn();
        constructor(private callOnDispose: () => void) {}
        dispose() {
            this.callOnDispose?.();
        }
    }

    class EventEmitter<T> {
        private listeners: ((data: T) => void)[] = [];
        event = (listener: (data: T) => void) => {
            this.listeners.push(listener);
            return {
                dispose: () => {
                    this.listeners = this.listeners.filter((l) => l !== listener);
                },
            };
        };
        fire = (data: T) => {
            this.listeners.forEach((l) => {
                l(data);
            });
        };
        dispose = vi.fn();
    }

    const onDidChangeTabsEmitter = new EventEmitter<unknown>();
    const onDidChangeTabGroupsEmitter = new EventEmitter<unknown>();
    const onDidChangeWindowStateEmitter = new EventEmitter<unknown>();
    const onDidChangeConfigurationEmitter = new EventEmitter<unknown>();
    const onDidSaveTextDocumentEmitter = new EventEmitter<unknown>();
    const onDidSaveNotebookDocumentEmitter = new EventEmitter<unknown>();
    const onDidChangeActiveNotebookEditorEmitter = new EventEmitter<unknown>();
    const onDidChangeWorkspaceFoldersEmitter = new EventEmitter<unknown>();

    class FileSystemError extends Error {
        readonly code: string;
        constructor(messageOrUri?: string | object, code: string = 'Unknown') {
            const msg = messageOrUri && typeof messageOrUri !== 'string' ? String(messageOrUri) : messageOrUri || '';
            super(msg);
            this.code = code;
            this.name = 'FileSystemError';
        }
        static Unavailable(message?: string | object) {
            return new FileSystemError(message, 'Unavailable');
        }
        static FileNotFound(message?: string | object) {
            return new FileSystemError(message, 'FileNotFound');
        }
        static NoPermissions(message?: string | object) {
            return new FileSystemError(message, 'NoPermissions');
        }
        static FileExists(message?: string | object) {
            return new FileSystemError(message, 'FileExists');
        }
        static FileNotADirectory(message?: string | object) {
            return new FileSystemError(message, 'FileNotADirectory');
        }
        static FileIsADirectory(message?: string | object) {
            return new FileSystemError(message, 'FileIsADirectory');
        }
    }

    enum CommentThreadCollapsibleState {
        Collapsed = 0,
        Expanded = 1,
    }

    enum CommentThreadState {
        Unresolved = 0,
        Resolved = 1,
    }

    enum CommentMode {
        Preview = 0,
        Editing = 1,
    }

    class MockCommentThread {
        canReply = true;
        collapsibleState = CommentThreadCollapsibleState.Expanded;
        comments: readonly unknown[] = [];
        contextValue?: string;
        constructor(
            public readonly uri: unknown,
            public readonly range: unknown,
            comments: readonly unknown[],
        ) {
            this.comments = comments;
        }
        dispose = vi.fn();
    }

    class MarkdownString {
        constructor(public value: string = '') {}
        appendMarkdown(value: string): MarkdownString {
            this.value += value;
            return this;
        }
        appendCodeblock(value: string, language?: string): MarkdownString {
            this.value += `\n\`\`\`${language || ''}\n${value}\n\`\`\`\n`;
            return this;
        }
    }

    class MockCommentController {
        commentingRangeProvider?: unknown;
        constructor(
            public readonly id: string,
            public readonly label: string,
        ) {}
        createCommentThread = vi
            .fn()
            .mockImplementation((uri: unknown, range: unknown, comments: readonly unknown[]) => {
                return new MockCommentThread(uri, range, comments);
            });
        dispose = vi.fn();
    }

    class ThemeColor {
        constructor(public id: string) {}
    }

    class FileDecoration {
        constructor(
            public badge?: string,
            public tooltip?: string,
            public color?: ThemeColor,
        ) {}
    }

    let mockWorkspaceFolders: { uri: Uri; name: string; index: number }[] = [
        {
            uri: Uri.file('/root'),
            name: 'mock-folder',
            index: 0,
        },
    ];

    const base: Record<string, unknown> = {
        ProgressLocation: { Notification: 15 },
        ViewColumn: {
            Active: -1,
            Beside: -2,
            One: 1,
            Two: 2,
            Three: 3,
        },
        Position,
        Range,
        Selection,
        Disposable,
        EventEmitter,
        CommentThreadCollapsibleState,
        CommentThreadState,
        CommentMode,
        MarkdownString,
        ThemeColor,
        FileDecoration,
        comments: {
            createCommentController: vi.fn().mockImplementation((id: string, label: string) => {
                return new MockCommentController(id, label);
            }),
        },
        FileChangeType: {
            Changed: 1,
            Created: 2,
            Deleted: 3,
        },
        FileType: {
            Unknown: 0,
            File: 1,
            Directory: 2,
            SymbolicLink: 64,
        },
        FileSystemError,

        Uri,
        TabInputText: class MockTabInputText {
            constructor(public uri: unknown) {}
        },
        TabInputNotebook: class MockTabInputNotebook {
            constructor(
                public uri: unknown,
                public notebookType: string,
            ) {}
        },
        TabInputTextDiff: class MockTabInputTextDiff {
            constructor(
                public original: unknown,
                public modified: unknown,
            ) {}
        },
        TabInputNotebookDiff: class MockTabInputNotebookDiff {
            constructor(
                public original: unknown,
                public modified: unknown,
                public notebookType: string,
            ) {}
        },
        TabInputCustom: class MockTabInputCustom {
            constructor(
                public uri: unknown,
                public viewType: string,
            ) {}
        },
        env: {
            language: 'en',
            openExternal: vi.fn(),
            clipboard: {
                writeText: vi.fn().mockResolvedValue(undefined),
                readText: vi.fn().mockResolvedValue(''),
            },
        },
        l10n: {
            bundle: undefined,
            uri: undefined,
            t: vi.fn().mockImplementation(
                (
                    messageOrOptions:
                        | string
                        | {
                              message: string;
                              args?: Array<string | number | boolean> | Record<string, string | number | boolean>;
                              comment?: string | string[];
                          },
                    ...args: Array<string | number | boolean | Record<string, string | number | boolean>>
                ) => {
                    const rawMessage =
                        typeof messageOrOptions === 'string' ? messageOrOptions : messageOrOptions.message;
                    const rawArgs =
                        typeof messageOrOptions === 'string'
                            ? args.length === 1 && typeof args[0] === 'object' && args[0] !== null
                                ? args[0]
                                : (args as Array<string | number | boolean>)
                            : (messageOrOptions.args ?? []);
                    if (Array.isArray(rawArgs)) {
                        return rawMessage.replace(/\{(\d+)\}/g, (match, idxStr: string) => {
                            const idx = Number(idxStr);
                            return idx >= 0 && idx < rawArgs.length ? String(rawArgs[idx]) : match;
                        });
                    }
                    return rawMessage.replace(/\{([^}]+)\}/g, (match, key: string) => {
                        return Object.hasOwn(rawArgs, key) ? String(rawArgs[key]) : match;
                    });
                },
            ),
        },
        window: {
            get activeTextEditor() {
                return activeTextEditorState;
            },
            set activeTextEditor(editor: unknown) {
                activeTextEditorState = editor;
            },
            showErrorMessage: vi.fn(),
            showInformationMessage: vi.fn(),
            showWarningMessage: vi.fn(),
            showInputBox: vi.fn(),
            showQuickPick: vi.fn(),
            createQuickPick: vi.fn().mockReturnValue({
                items: [],
                placeholder: '',
                matchOnDescription: false,
                matchOnDetail: false,
                value: '',
                selectedItems: [],
                activeItems: [],
                onDidChangeValue: vi.fn().mockReturnValue({ dispose: vi.fn() }),
                onDidChangeActive: vi.fn().mockReturnValue({ dispose: vi.fn() }),
                onDidAccept: vi.fn().mockReturnValue({ dispose: vi.fn() }),
                onDidHide: vi.fn().mockReturnValue({ dispose: vi.fn() }),
                show: vi.fn(),
                hide: vi.fn(),
                dispose: vi.fn(),
            }),
            withProgress: vi.fn().mockImplementation(async (_: unknown, task: () => Promise<unknown>) => task()),
            setStatusBarMessage: vi.fn(),
            createOutputChannel: vi.fn().mockImplementation((name: string) => ({
                name,
                append: vi.fn(),
                appendLine: vi.fn(),
                replace: vi.fn(),
                clear: vi.fn(),
                show: vi.fn(),
                hide: vi.fn(),
                dispose: vi.fn(),
                logLevel: 3, // LogLevel.Info
                onDidChangeLogLevel: vi.fn().mockReturnValue({ dispose: vi.fn() }),
                trace: vi.fn(),
                debug: vi.fn(),
                info: vi.fn(),
                warn: vi.fn(),
                error: vi.fn(),
            })),
            registerCustomEditorProvider: vi.fn().mockReturnValue({ dispose: vi.fn() }),
            registerWebviewViewProvider: vi.fn().mockReturnValue({ dispose: vi.fn() }),
            tabGroups: {
                all: [],
                activeTabGroup: { activeTab: undefined },
                onDidChangeTabs: onDidChangeTabsEmitter.event,
                onDidChangeTabGroups: onDidChangeTabGroupsEmitter.event,
                close: vi.fn(),
            },
            visibleTextEditors: [],
            get activeNotebookEditor() {
                return activeNotebookEditorState;
            },
            onDidChangeActiveNotebookEditor: onDidChangeActiveNotebookEditorEmitter.event,
            onDidChangeWindowState: onDidChangeWindowStateEmitter.event,
            state: { focused: true, active: true },
        },
        workspace: {
            get textDocuments() {
                return [];
            },
            get notebookDocuments() {
                return [];
            },
            get workspaceFolders() {
                return mockWorkspaceFolders;
            },
            set workspaceFolders(val) {
                mockWorkspaceFolders = val;
            },
            updateWorkspaceFolders: vi
                .fn()
                .mockImplementation(
                    (
                        start: number,
                        deleteCount: number | undefined | null,
                        ...workspaceFoldersToAdd: { uri: Uri; name?: string }[]
                    ) => {
                        const added = workspaceFoldersToAdd.map((f, i) => ({
                            uri: f.uri,
                            name: f.name || `folder-${start + i}`,
                            index: start + i,
                        }));
                        const removed = mockWorkspaceFolders.slice(start, start + (deleteCount ?? 0));

                        const newFolders = [...mockWorkspaceFolders];
                        newFolders.splice(start, deleteCount ?? 0, ...added);
                        newFolders.forEach((f, i) => {
                            f.index = i;
                        });
                        mockWorkspaceFolders = newFolders;

                        onDidChangeWorkspaceFoldersEmitter.fire({
                            added,
                            removed,
                        });
                        return true;
                    },
                ),
            onDidChangeWorkspaceFolders: onDidChangeWorkspaceFoldersEmitter.event,
            getWorkspaceFolder: vi.fn().mockImplementation((uri: { fsPath: string }) => {
                return mockWorkspaceFolders.find((f) => {
                    const folderPath = f.uri.fsPath.replace(/\\/g, '/').toLowerCase();
                    const filePath = uri.fsPath.replace(/\\/g, '/').toLowerCase();
                    return filePath === folderPath || filePath.startsWith(`${folderPath}/`);
                });
            }),
            getConfiguration: vi.fn().mockReturnValue({
                get: vi.fn().mockImplementation((_key: string, defaultValue: unknown) => defaultValue),
                inspect: vi.fn().mockReturnValue(undefined),
                update: vi.fn().mockResolvedValue(undefined),
            }),
            onDidChangeConfiguration: onDidChangeConfigurationEmitter.event,
            onDidSaveTextDocument: onDidSaveTextDocumentEmitter.event,
            onDidSaveNotebookDocument: onDidSaveNotebookDocumentEmitter.event,

            registerTextDocumentContentProvider: vi.fn().mockReturnValue({ dispose: vi.fn() }),
            findFiles: vi.fn().mockResolvedValue([]),
            asRelativePath: vi.fn().mockImplementation((pathOrUri: string | { fsPath: string }) => {
                const fsPath = typeof pathOrUri === 'string' ? pathOrUri : pathOrUri.fsPath;
                for (const folder of mockWorkspaceFolders) {
                    const folderPath = folder.uri.fsPath;
                    if (fsPath.startsWith(folderPath)) {
                        return fsPath.substring(folderPath.length).replace(/^[/\\]/, '');
                    }
                }
                return fsPath.split(/[/\\]/).pop() || fsPath;
            }),
        },
        commands: {
            executeCommand: vi.fn(),
        },
        scm: {
            createSourceControl: vi.fn().mockImplementation((id: string, label: string, rootUri?: unknown) => {
                const resourceGroups: unknown[] = [];
                return {
                    id,
                    label,
                    rootUri,
                    inputBox: { value: '', placeholder: '' },
                    acceptInputCommand: undefined,
                    quickDiffProvider: undefined,
                    count: 0,
                    createResourceGroup: vi.fn().mockImplementation((groupId: string, groupLabel: string) => {
                        const group = {
                            id: groupId,
                            label: groupLabel,
                            resourceStates: [],
                            hideWhenEmpty: false,
                            contextValue: '',
                            dispose: vi.fn(),
                        };
                        resourceGroups.push(group);
                        return group;
                    }),
                    dispose: vi.fn(),
                };
            }),
        },
        _emitters: {
            onDidChangeTabs: onDidChangeTabsEmitter,
            onDidChangeTabGroups: onDidChangeTabGroupsEmitter,
            onDidChangeWindowState: onDidChangeWindowStateEmitter,
            onDidChangeConfiguration: onDidChangeConfigurationEmitter,
            onDidSaveTextDocument: onDidSaveTextDocumentEmitter,
            onDidSaveNotebookDocument: onDidSaveNotebookDocumentEmitter,
            onDidChangeActiveNotebookEditor: onDidChangeActiveNotebookEditorEmitter,
            onDidChangeWorkspaceFolders: onDidChangeWorkspaceFoldersEmitter,
        },
    };

    // Shallow merge each top-level key so overrides extend rather than replace namespaces
    for (const key of Object.keys(overrides)) {
        const baseVal = base[key];
        const overrideVal = overrides[key];
        if (
            baseVal &&
            typeof baseVal === 'object' &&
            !Array.isArray(baseVal) &&
            overrideVal &&
            typeof overrideVal === 'object' &&
            !Array.isArray(overrideVal)
        ) {
            base[key] = { ...(baseVal as Record<string, unknown>), ...(overrideVal as Record<string, unknown>) };
        } else {
            base[key] = overrideVal;
        }
    }

    return base;
}
