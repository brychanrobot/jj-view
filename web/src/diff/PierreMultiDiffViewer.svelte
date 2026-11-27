<!--
  Copyright 2026 Google LLC
  SPDX-License-Identifier: Apache-2.0
-->
<script lang="ts">
import {
    CodeView,
    type CodeViewDiffItem,
    type CodeViewFileItem,
    type CodeViewOptions,
    type DiffLineAnnotation,
    type LineAnnotation,
    parseDiffFromFile,
} from '@pierre/diffs';
import { onDestroy, onMount, untrack } from 'svelte';
import type { HostPlatform } from '../../../src/core/host/host-system';
import { t } from '../../../src/core/l10n';
import { stripLeadingSeparators } from '../../../src/core/path-utils';
import type { CommentThreadHandle } from '../comments/comments-store.svelte';
import { ThreadAnnotationMounts } from '../comments/thread-annotation-mounts';
import type { MultiDiffFileEntry } from '../tabs/tab-types';
import { isBinaryFile, isImageByExtension } from './binary-detection';
import {
    buildEditorContextJson,
    cleanViewerFilename,
    type EditorChatContextSelection,
    resolveMultiDiffSelection,
} from './chat-context-selection';
import { handleEditorKeyDown } from './editor-shortcuts';
import { ensureHighlighterRegistered, isLightTheme } from './highlighter-setup';
import {
    adoptDiffCustomStyles,
    DEFAULT_COLLAPSED_CONTEXT_THRESHOLD,
    enhanceCodeViewDiffItemSeparators,
    HUNK_EXPANSION_CSS,
} from './hunk-expansion';
import ImageDiffViewer from './ImageDiffViewer.svelte';

interface Props {
    title: string;
    files: MultiDiffFileEntry[];
    platform?: HostPlatform | string;
    theme?: string;
    onSave?: (filename: string, newContent: string) => Promise<void> | void;
    onDiscard?: (filename: string, newContent?: string) => Promise<void> | void;
    /** Review threads per entry, keyed by {@link MultiDiffFileEntry.filename}. */
    commentThreads?: ReadonlyMap<string, readonly CommentThreadHandle[]>;
    onReplyToThread?: (handle: CommentThreadHandle, text: string, resolve: boolean) => Promise<void>;
    onSetThreadResolved?: (handle: CommentThreadHandle, resolved: boolean) => Promise<void>;
    onAddSelectionToChat?: () => Promise<void> | void;
}

let {
    title,
    files,
    platform,
    theme: themeProp = '',
    onSave: _onSave,
    onDiscard: _onDiscard,
    commentThreads,
    onReplyToThread,
    onSetThreadResolved,
    onAddSelectionToChat,
}: Props = $props();

let containerEl: HTMLDivElement | null = $state(null);
let diffStyle: 'split' | 'unified' = $state('split');
let codeView: CodeView<CommentThreadHandle> | null = null;
const threadMounts = new ThreadAnnotationMounts({
    onReply: (handle, text, resolve) => onReplyToThread?.(handle, text, resolve) ?? Promise.resolve(),
    onSetResolved: (handle, resolved) => onSetThreadResolved?.(handle, resolved) ?? Promise.resolve(),
});

/**
 * Which threads are anchored where. Mounted thread views track edits to a
 * thread on their own (the handle is reactive), so the view only needs to be
 * rebuilt when threads appear or disappear, not on every comments poll.
 */
const threadLayoutKey = $derived(
    files
        .map((file) =>
            (commentThreads?.get(file.filename) ?? [])
                .map((handle) => `${handle.id}@${handle.thread.line ?? 0}`)
                .join(','),
        )
        .join('|'),
);

const imageFiles = $derived(files.filter((file) => isImageByExtension(file.filename, platform)));

function threadsFor(file: MultiDiffFileEntry): readonly CommentThreadHandle[] {
    return commentThreads?.get(file.filename) ?? [];
}

function fileAnnotations(file: MultiDiffFileEntry): LineAnnotation<CommentThreadHandle>[] {
    return threadsFor(file).map((handle) => ({ lineNumber: Math.max(0, handle.thread.line ?? 0), metadata: handle }));
}

function diffAnnotations(file: MultiDiffFileEntry, isDeleted: boolean): DiffLineAnnotation<CommentThreadHandle>[] {
    return threadsFor(file).map((handle) => ({
        side: isDeleted ? 'deletions' : 'additions',
        lineNumber: Math.max(0, handle.thread.line ?? 0),
        metadata: handle,
    }));
}

function cleanup(): void {
    threadMounts.unmountAll();
    if (codeView) {
        codeView.cleanUp();
        codeView = null;
    }
}

function buildCodeViewOptions(
    effectiveTheme: string,
    themeType: 'light' | 'dark',
): CodeViewOptions<CommentThreadHandle, undefined> {
    return {
        diffStyle,
        expandUnchanged: false,
        disableFileHeader: false,
        enableLineSelection: true,
        collapsedContextThreshold: DEFAULT_COLLAPSED_CONTEXT_THRESHOLD,
        expansionLineCount: 10,
        hunkSeparators: 'line-info',
        unsafeCSS: HUNK_EXPANSION_CSS,
        theme: effectiveTheme,
        themeType,
        renderAnnotation: (annotation: LineAnnotation<CommentThreadHandle> | DiffLineAnnotation<CommentThreadHandle>) =>
            threadMounts.render(annotation.metadata),
        onPostRender: (node, _instance, phase, context) => {
            if (phase !== 'unmount') {
                adoptDiffCustomStyles(node);
                enhanceCodeViewDiffItemSeparators(node, context);
            }
        },
    };
}

function renderMultiDiff(): void {
    if (!containerEl || typeof window === 'undefined') {
        return;
    }

    cleanup();
    containerEl.innerHTML = '';

    ensureHighlighterRegistered();

    const effectiveTheme =
        themeProp ||
        (typeof document !== 'undefined' ? document.documentElement.getAttribute('data-theme') : null) ||
        'pierre-dark-soft';
    const isLight = isLightTheme(effectiveTheme);
    const themeType = isLight ? 'light' : 'dark';

    codeView = new CodeView<CommentThreadHandle>(buildCodeViewOptions(effectiveTheme, themeType));

    codeView.setup(containerEl);

    const items: (CodeViewDiffItem<CommentThreadHandle> | CodeViewFileItem<CommentThreadHandle>)[] = [];
    const currentFiles = untrack(() => files);

    for (const file of currentFiles) {
        const cleanName = stripLeadingSeparators(cleanViewerFilename(file.filename), platform);
        const cleanOldName = file.oldFilename
            ? stripLeadingSeparators(cleanViewerFilename(file.oldFilename), platform)
            : undefined;
        const orig = file.originalContent ?? '';
        const mod = file.modifiedContent ?? '';

        if (isBinaryFile(cleanName, mod, platform) || isBinaryFile(cleanName, orig, platform)) {
            continue;
        }

        const isRenamed =
            (file.fileStatus === 'renamed' || file.fileStatus === 'copied') &&
            Boolean(cleanOldName) &&
            cleanOldName !== cleanName;
        const isAdded = file.fileStatus ? file.fileStatus === 'added' : !orig && Boolean(mod);
        const isDeleted = file.fileStatus ? file.fileStatus === 'deleted' : Boolean(orig) && !mod;
        const oldFile = isAdded ? null : { name: isRenamed && cleanOldName ? cleanOldName : cleanName, contents: orig };
        const newFile = isDeleted ? null : { name: cleanName, contents: mod };

        if (orig === mod && !isAdded && !isDeleted && !isRenamed) {
            items.push({
                id: cleanName,
                type: 'file',
                file: { name: cleanName, contents: mod },
                annotations: fileAnnotations(file),
            });
            continue;
        }

        try {
            const fileDiff = parseDiffFromFile(oldFile, newFile);
            if (isRenamed) {
                fileDiff.type = orig === mod ? 'rename-pure' : 'rename-changed';
            } else if (file.fileStatus === 'modified') {
                fileDiff.type = 'change';
            }
            items.push({
                id: cleanName,
                type: 'diff',
                fileDiff,
                annotations: diffAnnotations(file, isDeleted),
            });
        } catch {
            items.push({
                id: cleanName,
                type: 'file',
                file: { name: cleanName, contents: mod || orig },
                annotations: fileAnnotations(file),
            });
        }
    }

    codeView.setItems(items);
}

function setDiffStyle(style: 'split' | 'unified'): void {
    if (diffStyle === style) {
        return;
    }
    diffStyle = style;

    const effectiveTheme =
        themeProp ||
        (typeof document !== 'undefined' ? document.documentElement.getAttribute('data-theme') : null) ||
        'pierre-dark-soft';
    const isLight = isLightTheme(effectiveTheme);
    const themeType = isLight ? 'light' : 'dark';

    if (codeView) {
        codeView.setOptions(buildCodeViewOptions(effectiveTheme, themeType));
        codeView.render(true);
        return;
    }
    renderMultiDiff();
}

export function getChatContextSelection(): EditorChatContextSelection | null {
    return (
        resolveMultiDiffSelection({
            files,
            platform,
            containerEl,
            codeView,
        }) ?? null
    );
}

function handleKeyDown(e: KeyboardEvent): void {
    handleEditorKeyDown(e, {
        isWorkingCopy: false,
        canUndo: false,
        canRedo: false,
        onSave: () => {},
        onUndo: () => {},
        onRedo: () => {},
        onAddSelectionToChat,
    });
}

onMount(() => {
    if (typeof window !== 'undefined') {
        window.addEventListener('keydown', handleKeyDown, true);
    }
    renderMultiDiff();
    return () => {
        cleanup();
    };
});

onDestroy(() => {
    if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleKeyDown, true);
    }
    cleanup();
});

$effect(() => {
    // Re-render if the files list, theme, or the set of anchored threads changes.
    const _f = files;
    const _t = themeProp;
    const _k = threadLayoutKey;
    untrack(() => {
        if (containerEl) {
            renderMultiDiff();
        }
    });
});

const multiDiffContextJson = $derived.by(() => {
    const firstEntry = files[0];
    const primaryUri = firstEntry ? (firstEntry.rightUri ?? firstEntry.leftUri) : undefined;
    return buildEditorContextJson({
        isInDiffEditor: true,
        resourceUri: primaryUri,
        isWorkingCopy: firstEntry?.isWorkingCopy,
        filename: firstEntry?.filename,
        fileStatus: firstEntry?.fileStatus,
    });
});
</script>

<div class="pierre-multi-diff-viewer" data-testid="pierre-multi-diff-viewer">
    <div class="diff-style-toggle-floating" role="group" aria-label={t('Diff style')}>
        <button
            type="button"
            class="toggle-btn"
            class:active={diffStyle === 'split'}
            onclick={() => setDiffStyle('split')}
            title={t('Side-by-side Diff')}
            data-testid="toggle-split-diff"
            data-style="split"
        >
            {t('Split')}
        </button>
        <button
            type="button"
            class="toggle-btn"
            class:active={diffStyle === 'unified'}
            onclick={() => setDiffStyle('unified')}
            title={t('Inline / Unified Diff')}
            data-testid="toggle-unified-diff"
            data-style="unified"
        >
            {t('Unified')}
        </button>
    </div>

    <div class="multi-diff-scroll-area">
        <div
            class="diff-content-container"
            data-testid="multi-diff-content-container"
            bind:this={containerEl}
            data-vscode-context={multiDiffContextJson}
        ></div>

        {#if imageFiles.length > 0}
            <div class="multi-diff-image-list" data-testid="multi-diff-image-list">
                {#each imageFiles as imgFile (imgFile.filename)}
                    <div class="multi-diff-image-card" data-testid="multi-diff-image-card">
                        <ImageDiffViewer
                            filename={imgFile.filename}
                            originalContent={imgFile.originalContent ?? ''}
                            modifiedContent={imgFile.modifiedContent ?? ''}
                            fileStatus={imgFile.fileStatus}
                            showHeader={true}
                        />
                    </div>
                {/each}
            </div>
        {/if}
    </div>
</div>

<style>
.pierre-multi-diff-viewer {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    width: 100%;
    overflow: hidden;
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: var(--vscode-font-family);
}

.diff-style-toggle-floating {
    position: absolute;
    top: 8px;
    right: 16px;
    z-index: 10;
    display: inline-flex;
    align-items: center;
    border-radius: 4px;
    border: 1px solid var(--vscode-widget-border, var(--vscode-input-border));
    background: var(--vscode-editor-background);
    padding: 2px;
    box-shadow: 0 2px 8px color-mix(in srgb, var(--vscode-widget-shadow, var(--vscode-foreground)) 20%, transparent);
}

.toggle-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    height: 22px;
    border: none;
    border-radius: 3px;
    background: transparent;
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    font-family: inherit;
    transition: background 0.15s ease, color 0.15s ease;
    white-space: nowrap;
    outline: none;
    user-select: none;
}

.toggle-btn:hover:not(.active) {
    background: var(--vscode-toolbar-hoverBackground, color-mix(in srgb, var(--vscode-foreground) 8%, transparent));
    color: var(--vscode-foreground);
}

.toggle-btn.active {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    font-weight: 600;
}

.multi-diff-scroll-area {
    flex: 1 1 0;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    overflow-x: hidden;
    position: relative;
    width: 100%;
    height: 100%;
}

.diff-content-container {
    position: relative;
    width: 100%;
}

.multi-diff-image-list {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 12px;
}

.multi-diff-image-card {
    border: 1px solid var(--vscode-widget-border);
    border-radius: 6px;
    overflow: hidden;
}
</style>
