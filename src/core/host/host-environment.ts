/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { JjStatusEntry } from '../jj-types';
import type { Uri } from '../uri-utils';
import type { Event } from './events';
import type { HostSystem } from './host-system';

export interface HostDisposable {
    dispose(): void;
}

export interface HostConfigurationChangeEvent {
    affectsConfiguration(section: string): boolean;
}

export interface HostUi {
    showInputBox(options?: {
        prompt?: string;
        value?: string;
        placeHolder?: string;
        password?: boolean;
        ignoreFocusOut?: boolean;
        validateInput?: (value: string) => string | null | undefined | Promise<string | null | undefined>;
    }): Promise<string | undefined>;
    showQuickPick<T extends { label: string; value?: unknown }>(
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
    ): Promise<T | undefined>;
    showMultiQuickPick<T extends { label: string; value?: unknown }>(
        items: T[],
        options?: { placeHolder?: string },
    ): Promise<T[] | undefined>;
    showInformation(message: string, ...actions: string[]): Promise<string | undefined>;
    showWarning(message: string, ...actions: string[]): Promise<string | undefined>;
    showModalWarning?(message: string, ...actions: string[]): Promise<string | undefined>;
    showErrorMessage(message: string, ...actions: string[]): Promise<string | undefined>;
    withProgress<T>(title: string, task: () => Promise<T>): Promise<T>;
    setStatusBarMessage?(message: string, timeoutMs?: number): void;
    readonly isActive?: boolean;
    readonly onDidChangeActive?: Event<boolean>;
    readonly isFocused?: boolean;
    readonly onDidChangeFocus?: Event<boolean>;
}

export interface HostConfig {
    get<T>(key: string): T | undefined;
    get<T>(key: string, defaultValue: T): T;
    update?<T>(key: string, value: T, scope?: 'user' | 'workspace'): Promise<void>;
    readonly onDidChangeConfiguration?: Event<HostConfigurationChangeEvent>;
}

export interface HostOpenOptions {
    preview?: boolean;
    beside?: boolean;
    preserveFocus?: boolean;
}

export interface MultiDiffResource {
    leftUri: Uri;
    rightUri: Uri;
    label: string;
    oldLabel?: string;
    status?: JjStatusEntry['status'];
}

export interface HostNavigation {
    openDiff(leftUri: Uri, rightUri: Uri, title: string, options?: HostOpenOptions): Promise<void>;
    openMultiDiff(title: string, resources: MultiDiffResource[], options?: HostOpenOptions): Promise<void>;
    openMergeEditor(resourceUri: Uri): Promise<void>;
    openCommitDetails(
        repoRoot: Uri,
        changeId: string,
        shortestChangeId?: string,
        isDivergent?: boolean,
        changeIdOffset?: number,
        options?: HostOpenOptions,
    ): Promise<void>;
    openFile(uri: Uri, options?: HostOpenOptions): Promise<void>;
    openFolder(folderUri: Uri, forceNewWindow?: boolean): Promise<void>;
    openExternal(target: Uri): Promise<void>;
    copyToClipboard(text: string): Promise<void>;
    openSettings(settingId?: string): Promise<void>;
    focusScmInput?(): Promise<void>;
    closeTab(uri: Uri): Promise<void>;
    highlightCommit?(repoRoot: Uri, changeId: string | undefined): void;
}

export interface TextSelectionRange {
    readonly startLine: number;
    readonly endLine: number;
}

export interface HostDiffTab {
    readonly originalUri: Uri;
    readonly modifiedUri: Uri;
    readonly label?: string;
    close(): Promise<void>;
}

export interface HostDocuments {
    readLineRangeText(uri: Uri, startLine1Based: number, endLine1Based: number): Promise<string>;
    replaceLineRangeAndSave(
        uri: Uri,
        lineRange: { startLine1Based: number; endLine1Based: number },
        replacementText: string,
    ): Promise<void>;
    saveIfDirty(uri: Uri): Promise<void>;
    getOpenDocumentText(uri: Uri): string | undefined;
    getActiveDocumentUri?(): Uri | undefined;
    getActiveDocumentSelections?(): readonly TextSelectionRange[] | undefined;
    getOpenDocumentUris?(): Uri[];
    getOpenDiffTabs?(): readonly HostDiffTab[];
    readonly onDidChangeActiveDocument?: Event<Uri | undefined>;
    readonly onDidSaveDocument?: Event<Uri>;
}

export interface HostWorkspaceFolder {
    readonly uri: Uri;
    readonly name: string;
}

export interface HostWorkspaceFoldersChangeEvent {
    readonly added: readonly HostWorkspaceFolder[];
    readonly removed: readonly HostWorkspaceFolder[];
}

export interface HostWorkspace {
    readonly workspaceFolders: readonly HostWorkspaceFolder[] | undefined;
    readonly onDidChangeWorkspaceFolders: Event<HostWorkspaceFoldersChangeEvent>;
    findFiles?(pattern: string, baseFolderUri?: Uri, maxResults?: number): Promise<Uri[]>;
}

export interface HostStorageChangeEvent {
    readonly key: string;
}

export interface HostStorage {
    get<T>(key: string): Promise<T | undefined>;
    get<T>(key: string, defaultValue: T): Promise<T>;
    update(key: string, value: unknown): Promise<void>;
    readonly onDidChange?: Event<HostStorageChangeEvent>;
    dispose?(): void;
}

export interface HostSecretsChangeEvent {
    readonly key: string;
}

export interface HostSecrets {
    get(key: string): Promise<string | undefined>;
    /**
     * Whether a value is stored under `key`. Prefer this over `get` when only
     * existence matters, so the secret itself never has to leave the host
     * (e.g. the daemon's credential store in standalone mode).
     */
    has(key: string): Promise<boolean>;
    store(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    readonly onDidChange?: Event<HostSecretsChangeEvent>;
    dispose?(): void;
}

export interface HostAuthSession {
    readonly id: string;
    readonly accessToken: string;
    readonly account: { readonly label: string; readonly id: string };
    readonly scopes: readonly string[];
}

export interface HostAuth {
    readonly supportsOAuth?: boolean;
    getSession(
        providerId: string,
        scopes: string[],
        options?: { silent?: boolean; createIfNone?: boolean; forceNewSession?: boolean },
    ): Promise<HostAuthSession | undefined>;
    getProviderHost?(providerId: string): string | undefined;
}

export interface HostExtensions {
    hasExtension(extensionId: string): boolean;
    openExtensionSearch?(extensionId: string): Promise<void>;
}

export interface HostCommands {
    registerCommand<T extends (...args: never[]) => unknown>(commandId: string, callback: T): HostDisposable;
    executeCommand<R = unknown>(commandId: string, ...args: unknown[]): Promise<R>;
    setContextKey(key: string, value: unknown): Promise<void>;
}

export interface HostViews {
    registerWebviewViewProvider(viewId: string, provider: unknown): HostDisposable;
    registerCustomEditorProvider(viewType: string, provider: unknown, options?: unknown): HostDisposable;
    registerFileSystemProvider(scheme: string, provider: unknown, options?: { isReadonly?: boolean }): HostDisposable;
    registerFileDecorationProvider(provider: unknown): HostDisposable;
}

/**
 * Selects how the host authenticates an outbound request. The caller names a
 * credential; it never handles the credential itself.
 *
 * - `git`: whatever git would send to the URL's host (git-remote-sso,
 *   gitcookies, credential helpers). `gitDir` scopes repo-local git config.
 * - `secret`: a Bearer token the host reads from {@link HostSecrets} under `key`.
 * - `bearer`: a Bearer token already held by the caller (e.g. an OAuth session).
 */
export type HostHttpAuth =
    | { readonly kind: 'git'; readonly gitDir?: string }
    | { readonly kind: 'secret'; readonly key: string }
    | { readonly kind: 'bearer'; readonly token: string };

export interface HostHttpRequest {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    /** Text body. HostHttp targets JSON APIs; binary payloads are not supported. */
    readonly body?: string;
    readonly auth?: HostHttpAuth;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

/**
 * Outbound HTTP performed by the host process rather than the UI. In the web
 * UI this routes through the daemon, which sidesteps CORS and keeps
 * credentials out of the page; in VS Code it runs in the extension host.
 */
export interface HostHttp {
    fetch(url: string, request?: HostHttpRequest): Promise<Response>;
    /**
     * Whether a `{ kind: 'git' }` request to `url` would carry a credential.
     * Lets callers choose authenticated endpoints up front (e.g. Gerrit's
     * `/a/` prefix) without ever seeing the credential.
     */
    hasGitCredentials(url: string, gitDir?: string): Promise<boolean>;
}

export interface HostEnvironment {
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
    readonly extensions?: HostExtensions;
    readonly system?: HostSystem;
}
