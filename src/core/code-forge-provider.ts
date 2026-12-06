/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Event } from './host/events';
import type { JjService } from './jj-service';
import type { CodeForgeChangeInfo, CommitParent, JjStatusEntry } from './jj-types';

export interface GitRemote {
    name: string;
    url: string;
}

export interface ChangeStatusRequest {
    commitId: string;
    changeId?: string;
    description?: string;
    bookmarks?: string[];
    parents?: CommitParent[];
    changes?: JjStatusEntry[];
}

export interface UploadedRevisionFile {
    newSha?: string;
    status?: string;
    oldPath?: string;
}

export interface UploadedRevisionDetails {
    files: Record<string, UploadedRevisionFile>;
    remoteDescription?: string;
}

export interface UploadedFileRequest {
    changeId: string;
    changeNumber?: number;
    revisionId: string;
    filePath: string;
    blobSha?: string;
}

export interface CodeForgeProvider {
    /** Unique ID of the provider (e.g. 'gerrit', 'github') */
    readonly id: string;
    /** User-friendly display name (e.g. 'Gerrit', 'GitHub') */
    readonly displayName: string;
    /** Terminology used for change units (e.g. 'CL' for Gerrit, 'PR' for GitHub) */
    readonly changeTerm: 'CL' | 'PR' | 'Change';
    /** Optional priority order for auto-detection (lower values detected first) */
    readonly priority?: number;
    /** Upload and change model supported by this forge ('revision', 'branch', or 'branch-stack') */
    readonly uploadModel?: 'revision' | 'branch' | 'branch-stack';

    /** Fires when change cache statuses or states are updated */
    readonly onDidUpdate: Event<void>;

    /** Determines if this provider is active for the current workspace and remotes */
    detect(workspaceRoot: string, remotes: GitRemote[]): Promise<boolean>;

    /** Returns true if a bookmark is managed internally by this code forge */
    isManagedBookmark?(bookmarkName: string): boolean;

    /** Retrieves the cached status info for a given change */
    getCachedChangeInfo(
        changeId?: string,
        description?: string,
        bookmarks?: string[],
        commitId?: string,
    ): CodeForgeChangeInfo | undefined;

    /** Batch fetches statuses from the network. Returns true if any cache state changed */
    fetchStatuses(changes: ChangeStatusRequest[], jj: JjService): Promise<boolean>;

    /**
     * Resolves the jj upload subcommand and arguments for pushing code.
     * Return undefined if this provider does not support uploading code.
     */
    getUploadCommand?(revision: string, hasBookmark?: boolean): { subcommand: string; args: string[] } | undefined;

    /** Directly uploads a single revision using the provider's upload mechanism */
    uploadRevision?(revision: string, jj: JjService): Promise<string>;

    /** Hook called when the provider starts or stops being the active provider */
    activate(): void;
    deactivate(): void;
    /** Hook to dispose provider resources */
    dispose?(): void;
    /** Hook to clear provider's cached data */
    clearCache(): void;
    /** Check if authentication is currently configured/available for this provider */
    hasAuth?(): Promise<boolean>;
    /** Optional per-host auth preference scope ID (defaults to `id` when omitted) */
    readonly authScopeId?: string;
    /** True if this provider supports managing authentication preferences/tokens */
    readonly isAuthManageable?: boolean;
    /** Returns custom authentication management items for this provider */
    getAuthManageItems?(): Promise<AuthManageItem[]>;

    /** Fetch all comment threads for a given change */
    getCommentThreads?(changeId: string, signal?: AbortSignal): Promise<CodeForgeCommentThread[]>;
    /** Reply to a comment thread */
    replyToCommentThread?(
        changeId: string,
        thread: CodeForgeCommentThread,
        body: string,
        resolved?: boolean,
    ): Promise<CodeForgeComment>;
    /** Resolve/unresolve a comment thread */
    resolveCommentThread?(changeId: string, thread: CodeForgeCommentThread, resolved: boolean): Promise<void>;

    /** Normalizes a commit description according to forge conventions (e.g. stripping forge trailers) */
    normalizeDescription?(description: string): string;

    /** Lazily resolves uploaded revision files and description when unavailable locally */
    fetchUploadedRevisionDetails?(
        info: CodeForgeChangeInfo,
        jj: JjService,
    ): Promise<UploadedRevisionDetails | undefined>;

    /** Fetch the raw content of a file in an uploaded revision/patchset from the forge */
    getUploadedFileContent?(request: UploadedFileRequest): Promise<Uint8Array | undefined>;

    /** Preemptively retarget inverted PRs/MRs before pushing commits to prevent forge auto-closure */
    prepareStackedChanges?(stack: StackCommitNode[]): Promise<void>;

    /** Synchronize a stack of commits by creating or retargeting chained PRs/MRs */
    syncStackedChanges?(stack: StackCommitNode[]): Promise<StackSyncResult>;
}

export interface StackCommitNode {
    commitId: string;
    changeId: string;
    description: string;
    bookmark: string;
}

export interface StackSyncResult {
    created: Array<{ changeId: string; prNumber: number; url: string; base: string; head: string }>;
    retargeted: Array<{ changeId: string; prNumber: number; url: string; oldBase: string; newBase: string }>;
    unchanged: Array<{ changeId: string; prNumber: number }>;
    errors?: Array<{ changeId: string; bookmark: string; message: string }>;
}

export interface CodeForgeComment {
    id: string;
    author: {
        name: string;
        username?: string;
        avatarUrl?: string;
    };
    body: string;
    createdAt: string;
    isDraft?: boolean;
}

export type CommentSide = 'PARENT' | 'REVISION';

export interface CommentRange {
    start_line: number;
    start_character: number;
    end_line: number;
    end_character: number;
}

export interface CodeForgeCommentThreadMetadata {
    side?: CommentSide;
    range?: CommentRange;
    commitId?: string;
    originalLine?: number;
    portedLine?: number;
    patchSet?: number;
}

export interface CodeForgeCommentThread {
    id: string;
    filePath?: string;
    line?: number;
    isResolved: boolean;
    metadata?: CodeForgeCommentThreadMetadata;
    comments: CodeForgeComment[];
}

export interface AuthManageItem {
    label: string;
    description?: string;
    detail?: string;
    picked?: boolean;
    alwaysShow?: boolean;
    execute(): Promise<void>;
}
