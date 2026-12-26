<!--
  Copyright 2026 Google LLC
  SPDX-License-Identifier: Apache-2.0
-->
<script lang="ts">
import { tick, untrack } from 'svelte';
import { writeClipboardText } from '../../../utils/clipboard';
import { formatCommitDescription } from '../../../utils/format-utils';
import {
    type CommitDetailsHostToWebviewMessage,
    CommitDetailsHostToWebviewMessageSchema,
} from '../../host/ipc/commit-details-schemas';
import type { CodeForgeChangeInfo } from '../../jj-schemas';
import type { JjBookmark, JjStatusEntry } from '../../jj-types';
import { t } from '../../l10n';
import { BasePill, BookmarkPill, PersonInfo, TagPill } from '../common/components';
import { isMacBrowser } from '../common/utils/platform-utils';
import { useRpcReceiver } from '../transport/bridge.svelte';

interface Props {
    changeId: string;
    changeIdShortest?: string;
    isDivergent?: boolean;
    changeIdOffset?: number;
    commitId: string;
    description: string;
    /** In-progress edit held by the host; seeds the editor on mount. */
    unsavedDraft?: string;
    files: JjStatusEntry[];
    isLoadingFiles?: boolean;
    isImmutable: boolean;
    isEmpty?: boolean;
    isConflict?: boolean;
    author?: { name: string; email: string; timestamp: string };
    committer?: { name: string; email: string; timestamp: string };
    bookmarks?: JjBookmark[];
    tags?: string[];
    titleWidthRuler?: number;
    bodyWidthRuler?: number;
    minChangeIdLength?: number;
    codeForgeChange?: CodeForgeChangeInfo;
    codeForgeNeedsUpload?: boolean;
    descriptionModifiedFromRemote?: boolean;
    unuploadedFilePaths?: string[];
    onSave: (description: string) => void;
    onOpenDiff: (file: JjStatusEntry, isImmutable: boolean, openBeside?: boolean) => void;
    onOpenMultiDiff: () => void;
    onCompareWithUploaded?: () => void;
    onDescriptionChange?: (description: string, selectionStart: number, selectionEnd: number) => void;
    onSplitFiles?: (paths: string[], placement: 'before' | 'after') => void;
    onOpenFileOnRemote?: (file: JjStatusEntry) => void;
    onCopyRemoteFileUrl?: (file: JjStatusEntry) => void;
    onOpenFileInWorkingCopy?: (file: JjStatusEntry) => void;
    onCopyFilePath?: (file: JjStatusEntry) => void;
    onCopyRelativeFilePath?: (file: JjStatusEntry) => void;
}

let {
    changeId,
    changeIdShortest,
    isDivergent = false,
    changeIdOffset,
    commitId,
    description,
    unsavedDraft,
    files,
    isLoadingFiles = false,
    isImmutable,
    isEmpty = false,
    isConflict = false,
    author,
    committer,
    bookmarks = [],
    tags = [],
    titleWidthRuler = 50,
    bodyWidthRuler = 72,
    minChangeIdLength = 1,
    codeForgeChange,
    codeForgeNeedsUpload = false,
    descriptionModifiedFromRemote = false,
    unuploadedFilePaths,
    onSave,
    onOpenDiff,
    onOpenMultiDiff,
    onCompareWithUploaded,
    onDescriptionChange,
    onSplitFiles,
    onOpenFileOnRemote,
    onCopyRemoteFileUrl,
    onOpenFileInWorkingCopy,
    onCopyFilePath,
    onCopyRelativeFilePath,
}: Props = $props();

const [idPart, offsetPart] = $derived(changeId.split('/'));
const shortId = $derived(changeIdShortest);
const hasShortId = $derived(Boolean(shortId && idPart.startsWith(shortId)));
const displayOffset = $derived(
    offsetPart || (isDivergent && changeIdOffset !== undefined ? String(changeIdOffset) : undefined),
);
const isActiveUploadedChange = $derived(codeForgeChange?.status === 'NEW');
const unuploadedSet = $derived(new Set(isActiveUploadedChange ? (unuploadedFilePaths ?? []) : []));

// Seed from the host's unsaved draft (if any) so a remounted editor resumes
// the edit; `description` stays the persisted baseline for isDirty.
let draftDescription = $state(unsavedDraft ?? description);
let prevDescription = $state(description);
let prevChangeId = $state(changeId);
let isSaving = $state(false);
let isApplyingExtensionEdit = false;
let saveTimeout: ReturnType<typeof setTimeout> | null = null;

let textareaRef = $state<HTMLTextAreaElement | null>(null);
let backdropRef = $state<HTMLDivElement | null>(null);
let containerRef = $state<HTMLDivElement | null>(null);
let menuEl = $state<HTMLDivElement | null>(null);

let selectedPaths = $state<Set<string>>(new Set());
let lastClickedIndex = $state<number | null>(null);
let contextMenu = $state<{ x: number; y: number; file: JjStatusEntry } | null>(null);
let menuPosX = $state(0);
let menuPosY = $state(0);
let prevSelectionChangeId = $state(untrack(() => changeId));
let menuOpenerEl: HTMLElement | null = null;

let containerHeight = $state(0);
let topSectionHeight = $state(0);
let editorHeaderHeight = $state(0);
let backdropTextHeight = $state(0);
let filesHeaderHeight = $state(0);
let filesContentHeight = $state(0);
let customEditorHeight = $state<number | null>(null);
let isResizingEditor = $state(false);
let resizeStartY = 0;
let resizeStartHeight = 0;
let activeResizeCleanup: (() => void) | null = null;

const SECTION_GAP = 16;
const CONTAINER_PADDING_Y = 36;
const MIN_EDITOR_WRAPPER = 112;
const MIN_FILES_LIST = 36;
const SCROLLBAR_CLEARANCE = 16;
const KEYBOARD_RESIZE_STEP = 24;

const minEditorSection = $derived(MIN_EDITOR_WRAPPER + (editorHeaderHeight || 26) + 8);
const minFilesSection = $derived(MIN_FILES_LIST + (filesHeaderHeight || 26) + 8);

const editorWrapperNeeded = $derived(
    Math.max(MIN_EDITOR_WRAPPER, (backdropTextHeight || 0) + 28 + SCROLLBAR_CLEARANCE),
);
const filesListNeeded = $derived(Math.max(MIN_FILES_LIST, (filesContentHeight || 0) + 4));

const editorSectionNeeded = $derived(editorWrapperNeeded + (editorHeaderHeight || 26) + 8);
const filesSectionNeeded = $derived(filesListNeeded + (filesHeaderHeight || 26) + 8);

const availableContentHeight = $derived(
    Math.max(
        MIN_EDITOR_WRAPPER + MIN_FILES_LIST + 70,
        containerHeight - topSectionHeight - CONTAINER_PADDING_Y - SECTION_GAP * 2,
    ),
);

const maxEditorSection = $derived(Math.max(minEditorSection, availableContentHeight - minFilesSection));

function clampEditorHeight(height: number): number {
    return Math.max(minEditorSection, Math.min(height, maxEditorSection));
}

const layoutAllocation = $derived.by(() => {
    const avail = availableContentHeight;
    if (customEditorHeight !== null) {
        const clampedEditor = clampEditorHeight(customEditorHeight);
        return {
            editorHeight: clampedEditor,
            filesHeight: Math.max(minFilesSection, avail - clampedEditor),
        };
    }

    const half = avail / 2;
    const edNeeded = editorSectionNeeded;
    const flNeeded = filesSectionNeeded;

    if (edNeeded + flNeeded <= avail) {
        return {
            editorHeight: edNeeded,
            filesHeight: flNeeded,
        };
    }

    if (edNeeded <= half) {
        return {
            editorHeight: edNeeded,
            filesHeight: avail - edNeeded,
        };
    }

    if (flNeeded <= half) {
        return {
            editorHeight: avail - flNeeded,
            filesHeight: flNeeded,
        };
    }

    return {
        editorHeight: half,
        filesHeight: half,
    };
});

function stopEditorResize(): void {
    activeResizeCleanup?.();
    activeResizeCleanup = null;
}

function handleResizeStart(e: PointerEvent): void {
    if (e.button !== 0 || containerHeight <= 0) {
        return;
    }
    e.preventDefault();
    stopEditorResize();
    const activePointerId = e.pointerId;
    resizeStartY = e.clientY;
    resizeStartHeight = layoutAllocation.editorHeight;
    isResizingEditor = true;
    const previousBodyCursor = document.body.style.cursor;
    const previousBodyUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const onPointerMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== activePointerId) {
            return;
        }
        customEditorHeight = clampEditorHeight(resizeStartHeight + (moveEvent.clientY - resizeStartY));
    };
    const onPointerEnd = (endEvent: PointerEvent): void => {
        if (endEvent.pointerId !== activePointerId) {
            return;
        }
        stopEditorResize();
    };
    const onWindowBlur = (): void => {
        stopEditorResize();
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
    window.addEventListener('blur', onWindowBlur);
    activeResizeCleanup = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerEnd);
        window.removeEventListener('pointercancel', onPointerEnd);
        window.removeEventListener('blur', onWindowBlur);
        isResizingEditor = false;
        document.body.style.cursor = previousBodyCursor;
        document.body.style.userSelect = previousBodyUserSelect;
    };
}

function handleResizeReset(): void {
    customEditorHeight = null;
    void tick().then(() => handleScroll());
}

function handleResizeKeydown(e: KeyboardEvent): void {
    if (e.key === 'ArrowUp') {
        e.preventDefault();
        customEditorHeight = clampEditorHeight(layoutAllocation.editorHeight - KEYBOARD_RESIZE_STEP);
        return;
    }
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        customEditorHeight = clampEditorHeight(layoutAllocation.editorHeight + KEYBOARD_RESIZE_STEP);
        return;
    }
    if (e.key === 'Home') {
        e.preventDefault();
        customEditorHeight = null;
    }
}

let copiedId = $state<'change' | 'commit' | null>(null);
let copyTimeout: ReturnType<typeof setTimeout> | null = null;

function copyToClipboard(text: string, id: 'change' | 'commit') {
    writeClipboardText(text)
        .then(() => {
            copiedId = id;
            if (copyTimeout) {
                clearTimeout(copyTimeout);
            }
            copyTimeout = setTimeout(() => {
                copiedId = null;
            }, 1500);
        })
        .catch(() => {});
}

function splitFilePath(filePath: string): { dir: string; name: string } {
    const lastSlash = filePath.lastIndexOf('/');
    if (lastSlash === -1) {
        return { dir: '', name: filePath };
    }
    return {
        dir: filePath.slice(0, lastSlash + 1),
        name: filePath.slice(lastSlash + 1),
    };
}

const totalAdditions = $derived(files.reduce((acc, f) => acc + (f.additions || 0), 0));
const totalDeletions = $derived(files.reduce((acc, f) => acc + (f.deletions || 0), 0));

const isDirty = $derived(draftDescription !== description);

$effect(() => {
    const current = description;
    const currentChangeId = changeId;
    untrack(() => {
        if (prevChangeId !== currentChangeId || draftDescription === prevDescription || draftDescription === current) {
            draftDescription = current;
            prevChangeId = currentChangeId;
        }
        prevDescription = current;
    });
});

// The textarea is server-rendered, so the user can type before hydration attaches listeners.
// Svelte's `bind:value` then adopts the typed DOM value during hydration without firing
// `oninput`, leaving the host unaware of the edit (no dirty marker, nothing to save or undo).
// Forward such a pre-hydration edit once the textarea is bound.
let initialHydrationChecked = false;
$effect(() => {
    const inputEl = textareaRef;
    if (!initialHydrationChecked && inputEl) {
        initialHydrationChecked = true;
        untrack(() => {
            const initialBaseline = unsavedDraft ?? description;
            if (!isApplyingExtensionEdit && draftDescription !== initialBaseline) {
                onDescriptionChange?.(draftDescription, inputEl.selectionStart, inputEl.selectionEnd);
            }
        });
    }
});

$effect(() => {
    return () => {
        if (saveTimeout) {
            clearTimeout(saveTimeout);
        }
        if (copyTimeout) {
            clearTimeout(copyTimeout);
        }
        stopEditorResize();
    };
});

useRpcReceiver<CommitDetailsHostToWebviewMessage>(CommitDetailsHostToWebviewMessageSchema, {
    saveFailed: () => {
        isSaving = false;
        if (saveTimeout) {
            clearTimeout(saveTimeout);
        }
    },
    saveComplete: ({ description: savedDescription, savedDraft }) => {
        isSaving = false;
        if (saveTimeout) {
            clearTimeout(saveTimeout);
        }
        if (savedDraft === undefined || draftDescription === savedDraft) {
            draftDescription = savedDescription;
            prevDescription = savedDescription;
        }
    },
    updateDescription: async ({ description: newDesc, selectionStart, selectionEnd }) => {
        isApplyingExtensionEdit = true;
        try {
            draftDescription = newDesc;
            await tick();
            if (textareaRef) {
                textareaRef.focus();
                textareaRef.setSelectionRange(selectionStart ?? 0, selectionEnd ?? 0);
            }
        } finally {
            isApplyingExtensionEdit = false;
        }
    },
    update: () => {},
});

function handleSave() {
    if (isImmutable || isSaving || !isDirty) {
        return;
    }
    isSaving = true;
    onSave(draftDescription);

    if (saveTimeout) {
        clearTimeout(saveTimeout);
    }
    saveTimeout = setTimeout(() => {
        isSaving = false;
    }, 15000);
}

async function handleFormat() {
    const newDescription = await formatCommitDescription(draftDescription, bodyWidthRuler);
    if (newDescription !== draftDescription) {
        draftDescription = newDescription;
        await tick();
        if (textareaRef) {
            textareaRef.focus();
            const len = newDescription.length;
            textareaRef.setSelectionRange(len, len);
            onDescriptionChange?.(newDescription, len, len);
        }
    }
}

function handleInput() {
    if (!isApplyingExtensionEdit && textareaRef) {
        onDescriptionChange?.(draftDescription, textareaRef.selectionStart, textareaRef.selectionEnd);
    }
}

function handleScroll() {
    if (backdropRef && textareaRef) {
        backdropRef.scrollTop = textareaRef.scrollTop;
        backdropRef.scrollLeft = textareaRef.scrollLeft;
    }
}

function handleKeydown(e: KeyboardEvent) {
    const isMac = isMacBrowser();
    const hasModifier = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (hasModifier && e.key === 's') {
        e.preventDefault();
        e.stopPropagation();
        handleSave();
    }
}

const lines = $derived(draftDescription.split('\n'));
const title = $derived(lines[0] ?? '');
const bodyLines = $derived(lines.slice(1));

const isTitleOver = $derived(title.length > titleWidthRuler);
const isBodyOver = $derived(bodyLines.some((l) => l.length > bodyWidthRuler));

const titleRulerColor = $derived(
    isTitleOver
        ? 'var(--vscode-errorForeground)'
        : 'var(--vscode-editorRuler-foreground, color-mix(in srgb, var(--vscode-editor-foreground, #cccccc), transparent 75%))',
);
const bodyRulerColor = $derived(
    isBodyOver
        ? 'var(--vscode-errorForeground)'
        : 'var(--vscode-editorRuler-foreground, color-mix(in srgb, var(--vscode-editor-foreground, #cccccc), transparent 75%))',
);

function escapeHtml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

const highlightedHtml = $derived.by(() => {
    let html = '';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const limit = i === 0 ? titleWidthRuler : bodyWidthRuler;
        if (line.length > limit) {
            const normal = escapeHtml(line.substring(0, limit));
            const error = escapeHtml(line.substring(limit));
            html += `<span class="highlight-normal">${normal}</span><span class="highlight-error">${error}</span>`;
        } else {
            html += `<span class="highlight-normal">${escapeHtml(line)}</span>`;
        }
        if (i < lines.length - 1) {
            html += '\n';
        }
    }
    if (draftDescription.endsWith('\n')) {
        html += '<br />';
    }
    return html;
});

const saveShortcutHint = isMacBrowser() ? '⌘S' : 'Ctrl+S';

function getFileIcon(status: string, conflicted?: boolean): string {
    if (conflicted) {
        return 'warning';
    }
    switch (status) {
        case 'added':
        case 'copied':
            return 'diff-added';
        case 'deleted':
            return 'diff-removed';
        case 'modified':
            return 'diff-modified';
        case 'renamed':
            return 'diff-renamed';
        default:
            return 'file';
    }
}

function getFileColor(status: string, conflicted?: boolean): string {
    if (conflicted) {
        return 'var(--vscode-gitDecoration-conflictingResourceForeground, #e51400)';
    }
    switch (status) {
        case 'added':
        case 'copied':
            return 'var(--vscode-gitDecoration-addedResourceForeground)';
        case 'deleted':
            return 'var(--vscode-gitDecoration-deletedResourceForeground)';
        case 'modified':
            return 'var(--vscode-gitDecoration-modifiedResourceForeground)';
        case 'renamed':
            return 'var(--vscode-gitDecoration-renamedResourceForeground)';
        default:
            return 'var(--vscode-foreground)';
    }
}

function closeContextMenu(restoreFocus = false): void {
    if (!contextMenu) {
        return;
    }
    contextMenu = null;
    if (restoreFocus && menuOpenerEl?.isConnected) {
        menuOpenerEl.focus({ preventScroll: true });
    }
    menuOpenerEl = null;
}

$effect(() => {
    const currentChangeId = changeId;
    const currentFiles = files;
    untrack(() => {
        if (prevSelectionChangeId !== currentChangeId) {
            prevSelectionChangeId = currentChangeId;
            if (selectedPaths.size > 0) {
                selectedPaths = new Set();
            }
            lastClickedIndex = null;
            closeContextMenu();
            return;
        }
        if (selectedPaths.size > 0) {
            const validPaths = new Set(currentFiles.map((f) => f.path));
            const filtered = Array.from(selectedPaths).filter((p) => validPaths.has(p));
            if (filtered.length !== selectedPaths.size) {
                selectedPaths = new Set(filtered);
            }
        }
        if (lastClickedIndex !== null) {
            if (selectedPaths.size === 0 || currentFiles.length === 0) {
                lastClickedIndex = null;
            } else if (lastClickedIndex >= currentFiles.length) {
                lastClickedIndex = currentFiles.length - 1;
            }
        }
        if (contextMenu) {
            const updatedFile = currentFiles.find((f) => f.path === contextMenu?.file.path);
            if (!updatedFile) {
                closeContextMenu();
            } else if (updatedFile.status !== contextMenu.file.status) {
                contextMenu = { ...contextMenu, file: updatedFile };
            }
        }
    });
});

$effect(() => {
    const menu = contextMenu;
    const el = menuEl;
    if (!menu || !el || typeof window === 'undefined') {
        return;
    }

    const rect = el.getBoundingClientRect();
    const maxX = Math.max(8, window.innerWidth - rect.width - 8);
    const maxY = Math.max(8, window.innerHeight - rect.height - 8);
    menuPosX = Math.max(8, Math.min(menu.x, maxX));
    menuPosY = Math.max(8, Math.min(menu.y, maxY));

    el.focus({ preventScroll: true });

    const handleOutsideDismiss = (event: Event): void => {
        if (!(event.target instanceof Node) || !el.contains(event.target)) {
            closeContextMenu();
        }
    };
    const handleBlurDismiss = (): void => {
        closeContextMenu();
    };

    window.addEventListener('pointerdown', handleOutsideDismiss, { capture: true });
    window.addEventListener('contextmenu', handleOutsideDismiss, { capture: true });
    window.addEventListener('scroll', handleOutsideDismiss, { capture: true });
    window.addEventListener('blur', handleBlurDismiss);
    window.addEventListener('resize', handleBlurDismiss);

    return () => {
        window.removeEventListener('pointerdown', handleOutsideDismiss, { capture: true });
        window.removeEventListener('contextmenu', handleOutsideDismiss, { capture: true });
        window.removeEventListener('scroll', handleOutsideDismiss, { capture: true });
        window.removeEventListener('blur', handleBlurDismiss);
        window.removeEventListener('resize', handleBlurDismiss);
    };
});

function handleFileClick(e: MouseEvent, file: JjStatusEntry, idx: number): void {
    const hasToggleModifier = e.ctrlKey || e.metaKey;
    if (e.shiftKey) {
        e.preventDefault();
        const anchor = lastClickedIndex ?? idx;
        const start = Math.min(anchor, idx);
        const end = Math.max(anchor, idx);
        const next = hasToggleModifier ? new Set(selectedPaths) : new Set<string>();
        for (let i = start; i <= end; i++) {
            const entry = files[i];
            if (entry) {
                next.add(entry.path);
            }
        }
        selectedPaths = next;
        if (lastClickedIndex === null) {
            lastClickedIndex = idx;
        }
        return;
    }

    if (hasToggleModifier) {
        e.preventDefault();
        const next = new Set(selectedPaths);
        if (next.has(file.path)) {
            next.delete(file.path);
        } else {
            next.add(file.path);
        }
        selectedPaths = next;
        lastClickedIndex = idx;
        return;
    }

    selectedPaths = new Set([file.path]);
    lastClickedIndex = idx;
    onOpenDiff($state.snapshot(file), isImmutable, e.altKey);
}

function handleFileContextMenu(e: MouseEvent, file: JjStatusEntry, idx: number): void {
    e.preventDefault();
    e.stopPropagation();
    if (!selectedPaths.has(file.path)) {
        selectedPaths = new Set([file.path]);
        lastClickedIndex = idx;
    }
    menuPosX = e.clientX;
    menuPosY = e.clientY;
    menuOpenerEl = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
    contextMenu = { x: e.clientX, y: e.clientY, file };
}

function triggerRemoteFileAction(action: 'open' | 'copy'): void {
    const targetFile = contextMenu?.file;
    closeContextMenu();
    if (!targetFile) {
        return;
    }
    const snapshot = $state.snapshot(targetFile);
    if (action === 'open') {
        onOpenFileOnRemote?.(snapshot);
        return;
    }
    onCopyRemoteFileUrl?.(snapshot);
}

function triggerLocalFileAction(action: 'openWorkingCopy' | 'copyPath' | 'copyRelativePath'): void {
    const targetFile = contextMenu?.file;
    closeContextMenu();
    if (!targetFile) {
        return;
    }
    const snapshot = $state.snapshot(targetFile);
    if (action === 'openWorkingCopy') {
        onOpenFileInWorkingCopy?.(snapshot);
        return;
    }
    if (action === 'copyPath') {
        onCopyFilePath?.(snapshot);
        return;
    }
    onCopyRelativeFilePath?.(snapshot);
}

function triggerSplit(placement: 'before' | 'after'): void {
    const pathsToSplit = files.filter((f) => selectedPaths.has(f.path)).map((f) => f.path);
    closeContextMenu();
    if (pathsToSplit.length === 0 || isImmutable) {
        return;
    }
    onSplitFiles?.(pathsToSplit, placement);
}

function handleWindowKeydown(e: KeyboardEvent): void {
    if (contextMenu && menuEl) {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeContextMenu(true);
            return;
        }
        if (e.key === 'Tab') {
            closeContextMenu();
            return;
        }
        const buttons = Array.from(menuEl.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'));
        if (buttons.length === 0) {
            return;
        }
        const activeIdx =
            document.activeElement instanceof HTMLButtonElement ? buttons.indexOf(document.activeElement) : -1;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            const nextIdx = activeIdx >= 0 && activeIdx < buttons.length - 1 ? activeIdx + 1 : 0;
            buttons[nextIdx].focus({ preventScroll: true });
            return;
        }
        if (e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            const prevIdx = activeIdx > 0 ? activeIdx - 1 : buttons.length - 1;
            buttons[prevIdx].focus({ preventScroll: true });
            return;
        }
        if (e.key === 'Home') {
            e.preventDefault();
            e.stopPropagation();
            buttons[0].focus({ preventScroll: true });
            return;
        }
        if (e.key === 'End') {
            e.preventDefault();
            e.stopPropagation();
            buttons[buttons.length - 1].focus({ preventScroll: true });
            return;
        }
        if (e.key === 'Enter' || e.key === ' ') {
            if (activeIdx >= 0) {
                e.preventDefault();
                e.stopPropagation();
                buttons[activeIdx].click();
            }
            return;
        }
        return;
    }

    if (e.key === 'Escape' && selectedPaths.size > 0) {
        const target = e.target;
        const inTextareaOrInput = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;
        const activeInTextareaOrInput =
            document.activeElement instanceof HTMLTextAreaElement || document.activeElement instanceof HTMLInputElement;
        if (inTextareaOrInput || activeInTextareaOrInput) {
            return;
        }
        const hasOpenOverlay = Boolean(
            document.querySelector(
                '[data-testid="quick-input-widget"], [data-testid="settings-modal"], [data-testid="context-menu"]',
            ),
        );
        if (hasOpenOverlay) {
            return;
        }
        const insideDetails =
            (target instanceof Node && Boolean(containerRef?.contains(target))) ||
            Boolean(document.activeElement && containerRef?.contains(document.activeElement)) ||
            (target === document.body && Boolean(containerRef?.isConnected));
        if (insideDetails) {
            e.preventDefault();
            selectedPaths = new Set();
            lastClickedIndex = null;
        }
    }
}

function getFileStatusLabel(status: JjStatusEntry['status']): string {
    switch (status) {
        case 'added':
            return t('added');
        case 'modified':
            return t('modified');
        case 'deleted':
            return t('deleted');
        case 'renamed':
            return t('renamed');
        case 'copied':
            return t('copied');
        default:
            return status;
    }
}
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="commit-details-container" bind:this={containerRef} bind:clientHeight={containerHeight}>
    <!-- Top Section (Status Badges + Metadata) -->
    <div class="top-section" bind:clientHeight={topSectionHeight}>
        <div class="pills-row">
            {#if isImmutable}
                <BasePill
                    className="badge-immutable"
                    title={t('This commit cannot be modified')}
                >
                    <span class="pill-label">{t('Immutable')}</span>
                </BasePill>
            {/if}
            {#if isEmpty}
                <BasePill
                    className="badge-empty"
                    title={t('This commit has no file changes')}
                >
                    <span class="pill-label">{t('Empty')}</span>
                </BasePill>
            {/if}
            {#if isConflict}
                <BasePill
                    className="badge-conflicted"
                    title={t('This commit has unresolved conflicts')}
                >
                    <span class="pill-label">{t('Conflicted')}</span>
                </BasePill>
            {/if}
            {#each bookmarks as b (`${b.name}-${b.remote}`)}
                <BookmarkPill bookmark={b} />
            {/each}
            {#each tags as tag (tag)}
                <TagPill {tag} />
            {/each}
        </div>

        {#if codeForgeChange && isActiveUploadedChange && codeForgeNeedsUpload}
            <div class="code-forge-banner" role="status" aria-live="polite">
                <div class="code-forge-banner-info">
                    <span class="codicon codicon-cloud-upload banner-icon" aria-hidden="true"></span>
                    <span class="banner-text">
                        {(unuploadedFilePaths !== undefined
                            ? unuploadedFilePaths.length === 0 && !descriptionModifiedFromRemote
                            : codeForgeChange.contentSynced === true) &&
                        (codeForgeChange.parentSynced === false || codeForgeChange.contentSynced === true)
                            ? t('Parent differs from {0}', codeForgeChange.displayLabel)
                            : t('Local changes differ from {0}', codeForgeChange.displayLabel)}
                    </span>
                </div>
                {#if onCompareWithUploaded && codeForgeChange.currentRevision && ((unuploadedFilePaths?.length ?? 0) > 0 || descriptionModifiedFromRemote)}
                    <button
                        type="button"
                        class="banner-action-button"
                        onclick={onCompareWithUploaded}
                        title={t('Compare local changes with uploaded revision ({0})', codeForgeChange.displayLabel)}
                        aria-label={t('Compare local changes with uploaded revision ({0})', codeForgeChange.displayLabel)}
                    >
                        <span class="codicon codicon-diff" aria-hidden="true"></span>
                        {t('Compare')}
                    </button>
                {/if}
            </div>
        {/if}

        <div class="metadata-section">
            <div class="id-chips-row">
                <div class="id-row">
                    <span class="id-label">{t('Change:')}</span>
                    <span
                        class="id-value"
                        class:immutable={isImmutable}
                        style:color={isImmutable
                            ? 'var(--vscode-descriptionForeground)'
                            : 'var(--vscode-gitDecoration-addedResourceForeground)'}
                        title={changeId}
                    >{#if hasShortId && shortId}<span class="change-id-prefix">{shortId}</span>{#if idPart.length > shortId.length}<span class="change-id-rest">{idPart.substring(shortId.length)}</span>{/if}{:else}{idPart}{/if}{#if displayOffset}<span class="change-id-offset">/{displayOffset}</span>{/if}</span>
                    <button
                        type="button"
                        class="copy-button"
                        onclick={() => copyToClipboard(changeId, 'change')}
                        title={t('Copy Change ID')}
                    >
                        <span class="codicon {copiedId === 'change' ? 'codicon-check copied-icon' : 'codicon-copy'}"></span>
                    </button>
                </div>
                <div class="id-row">
                    <span class="id-label">{t('Commit:')}</span>
                    <span class="id-value" title={commitId}>
                        {commitId.substring(0, 12)}
                    </span>
                    <button
                        type="button"
                        class="copy-button"
                        onclick={() => copyToClipboard(commitId, 'commit')}
                        title={t('Copy Commit ID')}
                    >
                        <span class="codicon {copiedId === 'commit' ? 'codicon-check copied-icon' : 'codicon-copy'}"></span>
                    </button>
                </div>
            </div>

            {#if author || committer}
                <div class="people-rows">
                    <PersonInfo person={author} label={t('Author')} />
                    <PersonInfo person={committer} label={t('Committer')} />
                </div>
            {/if}
        </div>
    </div>

    <!-- Description Editor Section -->
    <div
        class="section editor-section"
        style:height={containerHeight > 0 ? `${layoutAllocation.editorHeight}px` : undefined}
    >
        <div class="section-header" bind:clientHeight={editorHeaderHeight}>
            <div class="section-title-group">
                <label for="commit-message" class="section-title">
                    {t('Message')}
                </label>
                <span class="ruler-indicator" title={t('Configured rulers for title / body width')}>
                    {titleWidthRuler}/{bodyWidthRuler} ch
                </span>
                <a
                    href="command:workbench.action.openSettings?%5B%22jj-view.commit%22%5D"
                    title={t('Configure width rulers')}
                    class="settings-icon-btn"
                >
                    <span class="codicon codicon-settings-gear"></span>
                </a>
                {#if isActiveUploadedChange && descriptionModifiedFromRemote && onCompareWithUploaded}
                    <button
                        type="button"
                        class="diff-badge-button"
                        onclick={onCompareWithUploaded}
                        title={t('Commit message has changed since upload. Click to compare.')}
                        aria-label={t('Commit message modified since upload. Click to compare.')}
                    >
                        <span class="codicon codicon-diff" aria-hidden="true"></span>
                        {t('Modified since upload')}
                    </button>
                {/if}
            </div>
            <div class="editor-actions">
                {#if !isImmutable}
                    <button
                        type="button"
                        onclick={handleFormat}
                        title={t('Format body to {0} characters', bodyWidthRuler)}
                        class="secondary-button"
                    >
                        <span class="codicon codicon-word-wrap"></span>
                        {t('Format Body')}
                    </button>
                    <button
                        type="button"
                        title={t('Save Changes ({0})', saveShortcutHint)}
                        onclick={handleSave}
                        disabled={isSaving || !isDirty}
                        class="primary-button"
                        class:btn-dirty={isDirty && !isSaving}
                    >{isSaving
                        ? t('Saving...')
                        : isDirty
                          ? t('Save Changes ({0})', saveShortcutHint)
                          : t('Saved')}</button>
                {:else}
                    <span class="read-only-chip">
                        <span class="codicon codicon-lock"></span>
                        {t('Read-only')}
                    </span>
                {/if}
            </div>
        </div>
        <div
            class="editor-wrapper"
            class:is-immutable={isImmutable}
        >
            <div bind:this={backdropRef} class="editor-backdrop">
                <div class="backdrop-content">
                    <div
                        class="ruler title-ruler"
                        style:left={`calc(12px + ${titleWidthRuler}ch)`}
                        style:background-color={titleRulerColor}
                    ></div>
                    <div
                        class="ruler body-ruler"
                        style:left={`calc(12px + ${bodyWidthRuler}ch)`}
                        style:background-color={bodyRulerColor}
                    ></div>
                    <div class="backdrop-text" bind:clientHeight={backdropTextHeight}>{@html highlightedHtml}</div>
                </div>
            </div>
            <textarea
                id="commit-message"
                class="commit-textarea"
                bind:this={textareaRef}
                bind:value={draftDescription}
                disabled={isImmutable}
                oninput={handleInput}
                onscroll={handleScroll}
                onkeydown={handleKeydown}
            ></textarea>
        </div>
    </div>

    <div
        class="section-resizer"
        class:resizing={isResizingEditor}
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('Resize message editor')}
        aria-valuemin={Math.round(minEditorSection)}
        aria-valuemax={Math.round(maxEditorSection)}
        aria-valuenow={Math.round(clampEditorHeight(layoutAllocation.editorHeight))}
        title={t('Drag to resize message editor (double-click to reset)')}
        tabindex="0"
        data-testid="commit-message-resizer"
        onpointerdown={handleResizeStart}
        ondblclick={handleResizeReset}
        onkeydown={handleResizeKeydown}
    ></div>

    <!-- Changed Files Section -->
    <div
        class="section files-section"
        style:height={containerHeight > 0 ? `${layoutAllocation.filesHeight}px` : undefined}
    >
        <div class="section-header files-header" bind:clientHeight={filesHeaderHeight}>
            <div class="section-title-group">
                <h3 class="section-title">
                    {isLoadingFiles && files.length === 0 ? t('Changed Files') : t('Changed Files ({0})', files.length)}
                </h3>
                {#if totalAdditions > 0 || totalDeletions > 0}
                    <div class="diff-summary-badges">
                        {#if totalAdditions > 0}
                            <span class="stat-pill stat-added">+{totalAdditions}</span>
                        {/if}
                        {#if totalDeletions > 0}
                            <span class="stat-pill stat-deleted">-{totalDeletions}</span>
                        {/if}
                    </div>
                {/if}
            </div>
            <div class="files-header-actions">
                {#if isActiveUploadedChange && unuploadedFilePaths && unuploadedFilePaths.length > 0 && onCompareWithUploaded}
                    <button
                        type="button"
                        onclick={onCompareWithUploaded}
                        class="secondary-button unuploaded-diff-button"
                        title={t('Compare changed files with uploaded revision')}
                    >
                        <span class="codicon codicon-git-compare" aria-hidden="true"></span>
                        {t('Compare with Uploaded ({0})', unuploadedFilePaths.length)}
                    </button>
                {/if}
                <button
                    type="button"
                    onclick={onOpenMultiDiff}
                    class="secondary-button"
                >
                    <span class="codicon codicon-diff"></span>
                    {t('Multi-file Diff')}
                </button>
            </div>
        </div>
        <div class="files-list">
            <div class="files-items" bind:clientHeight={filesContentHeight}>
                {#if isLoadingFiles && files.length === 0}
                    <div class="no-files-message">
                        <span class="codicon codicon-loading codicon-modifier-spin"></span>
                        {t('Loading changed files...')}
                    </div>
                {:else if files.length === 0}
                    <div class="no-files-message">
                        <span class="codicon codicon-check-all"></span>
                        {t('No changed files.')}
                    </div>
                {:else}
                    {#each files as file, idx (file.path)}
                        {@const { dir, name } = splitFilePath(file.path)}
                        {@const conflictLabel = file.conflictSides
                            ? t('{0}-way conflict', file.conflictSides)
                            : t('Conflicted file')}
                        {@const isSelected = selectedPaths.has(file.path)}
                        <button
                            type="button"
                            class="file-row"
                            class:selected={isSelected}
                            data-selected={isSelected ? 'true' : 'false'}
                            data-file-path={file.path}
                            onclick={(e) => handleFileClick(e, file, idx)}
                            oncontextmenu={(e) => handleFileContextMenu(e, file, idx)}
                            onkeydown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    selectedPaths = new Set([file.path]);
                                    lastClickedIndex = idx;
                                    onOpenDiff($state.snapshot(file), isImmutable, e.altKey);
                                }
                            }}
                        >
                            <span
                                class="codicon codicon-{getFileIcon(file.status, file.conflicted)} file-icon"
                                style:color={getFileColor(file.status, file.conflicted)}
                                title={file.conflicted ? conflictLabel : undefined}
                                aria-label={file.conflicted ? conflictLabel : undefined}
                            ></span>
                            <span class="file-path-container" title={file.path}>
                                {#if dir}<span class="file-dir">{dir}</span>{/if}<span class="file-name" style:color={file.conflicted ? 'var(--vscode-gitDecoration-conflictingResourceForeground, #e51400)' : undefined}>{name}</span>
                            </span>
                            <span class="file-meta-group">
                                {#if file.additions !== undefined || file.deletions !== undefined}
                                    <span class="file-diff-stats">
                                        {#if (file.additions ?? 0) > 0}
                                            <span class="stat-added">+{file.additions}</span>
                                        {/if}
                                        {#if (file.deletions ?? 0) > 0}
                                            <span class="stat-deleted">-{file.deletions}</span>
                                        {/if}
                                    </span>
                                {/if}
                                {#if unuploadedSet.has(file.path)}
                                    <span
                                        class="file-status-badge status-unuploaded"
                                        title={t('File modified since upload to {0}', codeForgeChange?.providerName || t('remote'))}
                                    >{t('unuploaded')}</span>
                                {/if}
                                {#if file.conflicted}
                                    <span class="file-status-badge status-conflicted" title={conflictLabel}>{file.conflictSides ? t('{0}-way conflict', file.conflictSides) : t('conflicted')}</span>
                                {:else}
                                    <span class="file-status-badge status-{file.status}">{getFileStatusLabel(file.status)}</span>
                                {/if}
                            </span>
                        </button>
                    {/each}
                {/if}
            </div>
        </div>
    </div>

    {#if contextMenu}
        <div
            bind:this={menuEl}
            class="details-context-menu"
            data-testid="commit-details-file-context-menu"
            role="menu"
            tabindex="-1"
            style={`left: ${menuPosX}px; top: ${menuPosY}px;`}
            oncontextmenu={(e) => e.preventDefault()}
        >
            {#if !isImmutable}
                <button
                    type="button"
                    class="details-menu-item"
                    role="menuitem"
                    data-testid="details-split-before"
                    onclick={() => triggerSplit('before')}
                >
                    {t('Split into New Change Before')}
                </button>
                <button
                    type="button"
                    class="details-menu-item"
                    role="menuitem"
                    data-testid="details-split-after"
                    onclick={() => triggerSplit('after')}
                >
                    {t('Split into New Change After')}
                </button>
                <div class="details-menu-separator" role="separator"></div>
            {/if}
            {#if onOpenFileInWorkingCopy || onCopyFilePath || onCopyRelativeFilePath}
                {#if onOpenFileInWorkingCopy}
                    <button
                        type="button"
                        class="details-menu-item"
                        role="menuitem"
                        data-testid="details-open-file-working-copy"
                        onclick={() => triggerLocalFileAction('openWorkingCopy')}
                    >
                        {t('Open File in Working Copy')}
                    </button>
                {/if}
                {#if onCopyFilePath}
                    <button
                        type="button"
                        class="details-menu-item"
                        role="menuitem"
                        data-testid="details-copy-file-path"
                        onclick={() => triggerLocalFileAction('copyPath')}
                    >
                        {t('Copy Path')}
                    </button>
                {/if}
                {#if onCopyRelativeFilePath}
                    <button
                        type="button"
                        class="details-menu-item"
                        role="menuitem"
                        data-testid="details-copy-relative-file-path"
                        onclick={() => triggerLocalFileAction('copyRelativeFilePath')}
                    >
                        {t('Copy Relative Path')}
                    </button>
                {/if}
                <div class="details-menu-separator" role="separator"></div>
            {/if}
            <button
                type="button"
                class="details-menu-item"
                role="menuitem"
                data-testid="details-open-file-on-remote"
                onclick={() => triggerRemoteFileAction('open')}
            >
                {t('Open File on Remote')}
            </button>
            <button
                type="button"
                class="details-menu-item"
                role="menuitem"
                data-testid="details-copy-remote-file-url"
                onclick={() => triggerRemoteFileAction('copy')}
            >
                {t('Copy Remote File Link')}
            </button>
        </div>
    {/if}
</div>

<style>
    :global(html, body) {
        height: 100%;
        margin: 0;
        padding: 0;
    }

    :global(#root) {
        height: 100%;
    }

    .commit-details-container {
        display: flex;
        flex-direction: column;
        gap: 16px;
        height: 100%;
        min-height: 100%;
        padding: 16px 20px 20px;
        box-sizing: border-box;
        background-color: var(--vscode-editor-background);
        color: var(--vscode-editor-foreground);
        font-family: var(--vscode-font-family);
        overflow-y: auto;
    }

    .top-section {
        display: flex;
        flex-direction: column;
        gap: 16px;
        flex-shrink: 0;
    }

    /* Sections */
    .section {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    .section-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px 12px;
        min-height: 26px;
    }

    .section-title-group {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
    }

    .section-title {
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.6px;
        color: var(--vscode-descriptionForeground);
        margin: 0;
    }

    /* Top Pills Row */
    .pills-row {
        margin: 0;
        display: flex;
        gap: 6px;
        flex-wrap: wrap;
        align-items: center;
        font-size: 11px;
        font-weight: normal;
    }

    :global(.badge-immutable) {
        border: 1px solid color-mix(in srgb, var(--vscode-gitDecoration-untrackedResourceForeground), transparent 40%) !important;
        background-color: color-mix(in srgb, var(--vscode-gitDecoration-untrackedResourceForeground), transparent 88%) !important;
        color: var(--vscode-gitDecoration-untrackedResourceForeground) !important;
        text-transform: uppercase;
        font-weight: 700;
    }

    :global(.badge-empty) {
        border: 1px solid color-mix(in srgb, var(--vscode-gitDecoration-ignoredResourceForeground), transparent 40%) !important;
        background-color: color-mix(in srgb, var(--vscode-gitDecoration-ignoredResourceForeground), transparent 88%) !important;
        color: var(--vscode-gitDecoration-ignoredResourceForeground) !important;
        text-transform: uppercase;
        font-weight: 700;
    }

    :global(.badge-conflicted) {
        border: 1px solid color-mix(in srgb, var(--vscode-gitDecoration-conflictingResourceForeground), transparent 40%) !important;
        background-color: color-mix(in srgb, var(--vscode-gitDecoration-conflictingResourceForeground), transparent 88%) !important;
        color: var(--vscode-gitDecoration-conflictingResourceForeground) !important;
        text-transform: uppercase;
        font-weight: 700;
    }

    /* Metadata Section */
    .metadata-section {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    .id-chips-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
    }

    .id-row {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        background: color-mix(in srgb, var(--vscode-editor-background), var(--vscode-foreground) 3.5%);
        border: 1px solid color-mix(in srgb, var(--vscode-editor-foreground), transparent 86%);
        border-radius: 6px;
        padding: 3px 6px 3px 8px;
        font-size: 12px;
        transition: border-color 0.15s, background-color 0.15s;
    }

    .id-row:hover {
        border-color: color-mix(in srgb, var(--vscode-editor-foreground), transparent 72%);
    }

    .id-label {
        font-size: 11px;
        font-weight: 600;
        color: var(--vscode-descriptionForeground);
    }

    .id-value {
        font-family: var(--vscode-editor-font-family), monospace;
        font-size: 12px;
        color: var(--vscode-foreground);
        display: inline-flex;
        align-items: center;
    }

    .change-id-prefix {
        font-weight: bold;
    }

    .change-id-rest {
        opacity: 0.6;
    }

    .change-id-offset {
        color: var(--vscode-charts-purple);
    }

    .copy-button {
        background: transparent;
        border: none;
        color: var(--vscode-descriptionForeground);
        cursor: pointer;
        padding: 2px 4px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: 4px;
        transition: background-color 0.15s, color 0.15s;
    }

    .copy-button:hover {
        background-color: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.2));
        color: var(--vscode-foreground);
    }

    .copy-button .codicon {
        font-size: 12px;
    }

    :global(.copied-icon) {
        color: var(--vscode-gitDecoration-addedResourceForeground, #23d18b) !important;
    }

    .people-rows {
        display: flex;
        flex-direction: column;
        gap: 4px;
    }

    /* Message Editor Section */
    .editor-section {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    .ruler-indicator {
        font-size: 11px;
        color: var(--vscode-descriptionForeground);
        background: color-mix(in srgb, var(--vscode-editor-foreground), transparent 92%);
        padding: 1px 6px;
        border-radius: 10px;
        font-family: var(--vscode-editor-font-family), monospace;
    }

    .settings-icon-btn {
        color: var(--vscode-descriptionForeground);
        display: flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        border-radius: 4px;
        text-decoration: none;
        transition: background-color 0.15s, color 0.15s;
    }

    .settings-icon-btn:hover {
        background-color: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.15));
        color: var(--vscode-foreground);
    }

    .settings-icon-btn .codicon {
        font-size: 14px;
    }

    .editor-actions {
        display: flex;
        align-items: center;
        gap: 8px;
    }

    /* Buttons */
    .primary-button {
        background-color: var(--vscode-button-background);
        color: var(--vscode-button-foreground);
        border: 1px solid var(--vscode-button-border, transparent);
        padding: 3px 10px;
        font-size: 12px;
        font-weight: 500;
        border-radius: 6px;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
        line-height: normal;
        transition: background-color 0.15s, opacity 0.15s;
    }

    .primary-button:hover:not(:disabled) {
        background-color: var(--vscode-button-hoverBackground);
    }

    .primary-button:disabled {
        opacity: 0.6;
        cursor: default;
    }

    .primary-button.btn-dirty:not(:disabled) {
        box-shadow: 0 0 0 1px var(--vscode-focusBorder, #007fd4);
    }

    .primary-button.btn-dirty :global(.codicon-save) {
        animation: jiggle-icon 3s ease-in-out infinite;
    }

    .secondary-button {
        background-color: var(--vscode-button-secondaryBackground);
        color: var(--vscode-button-secondaryForeground);
        border: 1px solid var(--vscode-button-secondaryBorder, var(--vscode-button-border, transparent));
        padding: 3px 10px;
        font-size: 12px;
        font-weight: 500;
        border-radius: 6px;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        white-space: nowrap;
        cursor: pointer;
        line-height: normal;
        transition: background-color 0.15s;
    }

    .secondary-button:hover {
        background-color: var(--vscode-button-secondaryHoverBackground);
    }

    .read-only-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        color: var(--vscode-descriptionForeground);
        background: color-mix(in srgb, var(--vscode-editor-foreground), transparent 92%);
        padding: 2px 8px;
        border-radius: 10px;
    }

    @keyframes jiggle-icon {
        0%, 65%, 100% { transform: rotate(0deg); }
        70% { transform: rotate(12deg); }
        77% { transform: rotate(-8deg); }
        84% { transform: rotate(4deg); }
        91% { transform: rotate(-2deg); }
        98% { transform: rotate(0deg); }
    }

    /* Editor Wrapper */
    .editor-wrapper {
        position: relative;
        flex: 1;
        min-height: 0;
        display: flex;
        background-color: var(--vscode-input-background);
        border: 1px solid var(--vscode-input-border, color-mix(in srgb, var(--vscode-editor-foreground), transparent 82%));
        border-radius: 8px;
        font-family: var(--vscode-editor-font-family), monospace;
        font-size: var(--vscode-editor-font-size, 13px);
        line-height: 1.5em;
        overflow: hidden;
        transition: border-color 0.15s, box-shadow 0.15s;
    }

    .editor-wrapper:focus-within {
        border-color: var(--vscode-focusBorder, #007fd4);
        box-shadow: 0 0 0 1px var(--vscode-focusBorder, #007fd4);
    }

    .editor-wrapper.is-immutable {
        opacity: 0.9;
        background-color: color-mix(in srgb, var(--vscode-input-background), transparent 20%);
    }

    .editor-backdrop {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        overflow: hidden;
        pointer-events: none;
        z-index: 1;
    }

    .backdrop-content {
        position: relative;
        min-width: 100%;
        min-height: 100%;
        padding: 12px;
        box-sizing: border-box;
        color: var(--vscode-input-foreground);
    }

    .ruler {
        position: absolute;
        width: 1px;
        pointer-events: none;
        z-index: 1;
    }

    .title-ruler {
        top: 12px;
        bottom: auto;
        height: 1.5em;
    }

    .body-ruler {
        top: calc(12px + 1.5em);
        bottom: 12px;
    }

    .backdrop-text {
        position: relative;
        z-index: 2;
        white-space: pre;
        overflow-wrap: normal;
        font-family: inherit;
        font-size: inherit;
        line-height: inherit;
        tab-size: 4;
    }

    .backdrop-text :global(.highlight-normal) {
        background-color: var(--vscode-input-background);
    }

    .backdrop-text :global(.highlight-error) {
        color: var(--vscode-errorForeground);
        background-color: var(--vscode-input-background);
    }

    .commit-textarea {
        flex: 1;
        height: 100%;
        margin: 0;
        box-sizing: border-box;
        background-color: transparent;
        color: transparent;
        caret-color: var(--vscode-input-foreground);
        border: none;
        padding: 12px;
        resize: none;
        outline: none;
        font-family: inherit;
        font-size: inherit;
        line-height: inherit;
        z-index: 2;
        white-space: pre;
        overflow-wrap: normal;
        overflow-y: auto;
        overflow-x: auto;
        tab-size: 4;
    }

    .commit-textarea::-webkit-resizer {
        display: none !important;
        background: transparent !important;
    }

    .commit-textarea::selection {
        color: var(--vscode-input-foreground) !important;
        background-color: var(--vscode-editor-selectionBackground) !important;
    }

    /* Changed Files Section */
    .files-section {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    .diff-summary-badges {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-family: var(--vscode-editor-font-family), monospace;
    }

    .stat-pill {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        white-space: nowrap;
        padding: 1px 6px;
        border-radius: 10px;
        font-size: 11px;
        font-weight: 700;
        line-height: 14px;
        user-select: none;
    }

    .stat-added {
        color: var(--vscode-gitDecoration-addedResourceForeground, #23d18b);
        background: color-mix(in srgb, var(--vscode-gitDecoration-addedResourceForeground, #23d18b) 14%, transparent);
    }

    .stat-deleted {
        color: var(--vscode-gitDecoration-deletedResourceForeground, #f14c4c);
        background: color-mix(in srgb, var(--vscode-gitDecoration-deletedResourceForeground, #f14c4c) 14%, transparent);
    }

    .files-list {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        margin: 0 -8px;
    }

    .files-items {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    .file-row {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        padding: 5px 8px;
        border-radius: 4px;
        border: none;
        background: transparent;
        color: var(--vscode-foreground);
        font-family: inherit;
        text-align: left;
        cursor: pointer;
        transition: background-color 0.12s;
        box-sizing: border-box;
    }

    .file-row:nth-child(even) {
        background-color: var(--vscode-keybindingTable-rowsBackground, var(--vscode-tree-tableOddRowsBackground, rgba(128, 128, 128, 0.04)));
    }

    .file-row:hover {
        background-color: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.1));
    }

    .file-row:focus-visible {
        outline: 1px solid var(--vscode-focusBorder);
        background-color: var(--vscode-list-focusBackground, var(--vscode-list-hoverBackground));
    }

    .file-row.selected {
        background-color: var(
            --vscode-list-activeSelectionBackground,
            color-mix(in srgb, var(--vscode-focusBorder) 20%, transparent)
        );
        color: var(--vscode-list-activeSelectionForeground, var(--vscode-foreground));
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--vscode-focusBorder) 45%, transparent);
    }

    .file-row.selected:hover {
        background-color: var(
            --vscode-list-activeSelectionBackground,
            color-mix(in srgb, var(--vscode-focusBorder) 20%, transparent)
        );
    }

    .file-row.selected .file-dir,
    .file-row.selected .file-name {
        color: var(--vscode-list-activeSelectionForeground, var(--vscode-foreground));
    }

    .details-context-menu {
        position: fixed;
        z-index: 2500;
        min-width: 190px;
        max-width: 320px;
        background-color: var(
            --vscode-menu-background,
            var(--vscode-editorWidget-background, var(--vscode-sideBar-background, var(--vscode-editor-background)))
        );
        color: var(--vscode-menu-foreground, var(--vscode-foreground));
        border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border));
        border-radius: 6px;
        box-shadow: 0 4px 16px color-mix(in srgb, var(--vscode-widget-shadow, var(--vscode-foreground)) 22%, transparent);
        padding: 4px;
        font-family: var(--vscode-font-family);
        font-size: var(--vscode-font-size, 13px);
        user-select: none;
        outline: none;
    }

    .details-menu-item {
        display: flex;
        align-items: center;
        width: 100%;
        padding: 6px 10px;
        border: none;
        border-radius: 4px;
        background: transparent;
        color: inherit;
        font-family: inherit;
        font-size: inherit;
        text-align: left;
        cursor: pointer;
        outline: none;
        box-sizing: border-box;
    }

    .details-menu-item:hover,
    .details-menu-item:focus,
    .details-menu-item:focus-visible {
        background-color: var(--vscode-menu-selectionBackground, var(--vscode-list-activeSelectionBackground));
        color: var(--vscode-menu-selectionForeground, var(--vscode-list-activeSelectionForeground));
    }

    .details-menu-separator {
        height: 1px;
        margin: 4px 6px;
        background-color: var(--vscode-menu-separatorBackground, var(--vscode-widget-border));
    }

    .file-icon {
        font-size: 15px;
        width: 16px;
        height: 16px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
    }

    .file-path-container {
        flex: 0 1 auto;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        display: flex;
        align-items: baseline;
    }

    .file-dir {
        color: var(--vscode-descriptionForeground);
        font-size: 12px;
    }

    .file-name {
        color: var(--vscode-foreground);
        font-weight: 500;
    }

    .file-meta-group {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-left: auto;
        flex-shrink: 0;
    }

    .file-diff-stats {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        font-family: var(--vscode-editor-font-family), monospace;
    }

    .file-status-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        white-space: nowrap;
        font-size: 10px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        padding: 1px 6px;
        border-radius: 10px;
        line-height: 14px;
        user-select: none;
    }

    .file-status-badge.status-conflicted {
        color: var(--vscode-gitDecoration-conflictingResourceForeground, #e51400);
        background: color-mix(in srgb, var(--vscode-gitDecoration-conflictingResourceForeground, #e51400) 12%, transparent);
    }

    .file-status-badge.status-added,
    .file-status-badge.status-copied {
        color: var(--vscode-gitDecoration-addedResourceForeground, #23d18b);
        background: color-mix(in srgb, var(--vscode-gitDecoration-addedResourceForeground, #23d18b) 12%, transparent);
    }

    .file-status-badge.status-modified {
        color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d);
        background: color-mix(in srgb, var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d) 12%, transparent);
    }

    .file-status-badge.status-deleted {
        color: var(--vscode-gitDecoration-deletedResourceForeground, #f14c4c);
        background: color-mix(in srgb, var(--vscode-gitDecoration-deletedResourceForeground, #f14c4c) 12%, transparent);
    }

    .file-status-badge.status-renamed {
        color: var(--vscode-gitDecoration-renamedResourceForeground, #73c991);
        background: color-mix(in srgb, var(--vscode-gitDecoration-renamedResourceForeground, #73c991) 12%, transparent);
    }

    .file-status-badge.status-unuploaded {
        --unuploaded-accent: var(--vscode-charts-orange, var(--vscode-editorWarning-foreground));
        --unuploaded-fg: color-mix(in srgb, var(--unuploaded-accent) 55%, var(--vscode-foreground));
        color: var(--unuploaded-fg);
        background: color-mix(in srgb, var(--unuploaded-accent) 12%, transparent);
    }

    .code-forge-banner {
        --unuploaded-accent: var(--vscode-charts-orange, var(--vscode-editorWarning-foreground));
        --unuploaded-fg: color-mix(in srgb, var(--unuploaded-accent) 55%, var(--vscode-foreground));
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 10px;
        border-radius: 6px;
        background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background));
        border: 1px solid var(--vscode-widget-border, var(--vscode-editorWidget-border));
        border-left: 3px solid var(--unuploaded-fg);
    }

    .code-forge-banner-info {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 12px;
        color: var(--vscode-foreground);
    }

    .banner-icon {
        color: var(--unuploaded-fg);
    }

    .banner-action-button {
        display: flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        padding: 2px 8px;
        border-radius: 4px;
        white-space: nowrap;
        background: var(--vscode-button-secondaryBackground);
        color: var(--vscode-button-secondaryForeground);
        border: 1px solid var(--vscode-button-secondaryBorder, var(--vscode-button-border, transparent));
        cursor: pointer;
    }

    .banner-action-button:hover {
        background: var(--vscode-button-secondaryHoverBackground);
    }

    .banner-action-button:focus-visible,
    .diff-badge-button:focus-visible,
    .secondary-button:focus-visible {
        outline: 1px solid var(--vscode-focusBorder);
        outline-offset: 1px;
    }

    .diff-badge-button {
        --unuploaded-accent: var(--vscode-charts-orange, var(--vscode-editorWarning-foreground));
        --unuploaded-fg: color-mix(in srgb, var(--unuploaded-accent) 55%, var(--vscode-foreground));
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        padding: 1px 6px;
        border-radius: 4px;
        white-space: nowrap;
        background: color-mix(in srgb, var(--unuploaded-accent) 12%, transparent);
        border: 1px solid color-mix(in srgb, var(--unuploaded-accent) 45%, transparent);
        color: var(--unuploaded-fg);
        cursor: pointer;
        margin-left: 6px;
    }

    .diff-badge-button:hover {
        background: color-mix(in srgb, var(--unuploaded-accent) 20%, transparent);
    }

    .files-header-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
    }

    .unuploaded-diff-button {
        color: var(--vscode-button-secondaryForeground);
    }

    .unuploaded-diff-button .codicon {
        color: color-mix(
            in srgb,
            var(--vscode-charts-orange, var(--vscode-editorWarning-foreground)) 55%,
            var(--vscode-foreground)
        );
    }

    .no-files-message {
        display: flex;
        align-items: center;
        gap: 8px;
        color: var(--vscode-descriptionForeground);
        font-size: 12px;
        padding: 12px 8px;
        font-style: italic;
    }

    .section-resizer {
        position: relative;
        height: 8px;
        margin: -12px 0;
        flex-shrink: 0;
        cursor: row-resize;
        display: flex;
        align-items: center;
        justify-content: center;
        outline: none;
        touch-action: none;
    }

    .section-resizer::before {
        content: '';
        width: 100%;
        height: 1px;
        background-color: var(--vscode-widget-border);
        opacity: 0.9;
        transition:
            height 0.1s ease,
            background-color 0.1s ease,
            opacity 0.1s ease;
    }

    .section-resizer:hover::before,
    .section-resizer:focus-visible::before,
    .section-resizer.resizing::before {
        height: 3px;
        background-color: var(--vscode-sash-hoverBorder, var(--vscode-focusBorder));
        opacity: 1;
    }
</style>
