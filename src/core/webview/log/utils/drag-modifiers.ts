/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from '../../../l10n';

export interface PressedKeysState {
    r: boolean;
    shift: boolean;
    s: boolean;
    d: boolean;
    m: boolean;
    a: boolean;
    b: boolean;
}

export type WebviewDragMessage =
    | {
          type: 'rebaseCommit';
          payload: {
              sourceChangeId: string;
              targetChangeId: string;
              mode: 'source' | 'revision';
              placement?: 'onto' | 'before' | 'after';
          };
      }
    | { type: 'squashCommit'; payload: { sourceChangeId: string; targetChangeId: string; mode: 'into' | 'onto' } }
    | { type: 'duplicateCommit'; payload: { sourceChangeId: string; targetChangeId?: string } }
    | { type: 'mergeCommit'; payload: { sourceChangeId: string; targetChangeId: string } };

export interface DragActionModifier {
    id: string;
    label: string;
    shortLabel?: string;
    description: string;
    badgeText: string;
    shortcutHint: string;
    accentColor: string;
    priority: number;
    includesDescendants?: boolean;
    matches: (keys: PressedKeysState) => boolean;
    buildMessagePayload: (sourceChangeId: string, targetChangeId?: string) => WebviewDragMessage;
}

export const REBASE_BRANCH_MODIFIER: DragActionModifier = {
    id: 'rebase-branch',
    get label() {
        return t('Rebase Branch');
    },
    get shortLabel() {
        return t('Rebase Branch');
    },
    get description() {
        return t('Rebase branch (source & descendants)');
    },
    get badgeText() {
        return t('Rebase branch here');
    },
    get shortcutHint() {
        return t('Default');
    },
    accentColor: 'var(--vscode-jjView-dragBranch)',
    priority: 0,
    includesDescendants: true,
    matches: () => true,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'rebaseCommit',
        payload: { sourceChangeId, targetChangeId: targetChangeId || '', mode: 'source' },
    }),
};

export const REBASE_REVISION_MODIFIER: DragActionModifier = {
    id: 'rebase-revision',
    get label() {
        return t('Rebase Revision Only');
    },
    get shortLabel() {
        return t('Rebase Rev');
    },
    get description() {
        return t('Rebase revision only');
    },
    get badgeText() {
        return t('Rebase revision here');
    },
    shortcutHint: 'R',
    accentColor: 'var(--vscode-jjView-dragRevision)',
    priority: 10,
    matches: (keys) => keys.r,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'rebaseCommit',
        payload: { sourceChangeId, targetChangeId: targetChangeId || '', mode: 'revision' },
    }),
};

export const SQUASH_INTO_MODIFIER: DragActionModifier = {
    id: 'squash-into',
    get label() {
        return t('Squash Into Target');
    },
    get shortLabel() {
        return t('Squash Into');
    },
    get description() {
        return t('Squash source commit into target');
    },
    get badgeText() {
        return t('Squash into target here');
    },
    shortcutHint: 'S',
    accentColor: 'var(--vscode-jjView-dragSquash)',
    priority: 10,
    matches: (keys) => keys.s && !keys.shift,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'squashCommit',
        payload: { sourceChangeId, targetChangeId: targetChangeId || '', mode: 'into' },
    }),
};

export const SQUASH_ONTO_MODIFIER: DragActionModifier = {
    id: 'squash-onto',
    get label() {
        return t('Squash Onto Target');
    },
    get shortLabel() {
        return t('Squash Onto');
    },
    get description() {
        return t('Squash source onto target (new commit on top of target)');
    },
    get badgeText() {
        return t('Squash onto target here');
    },
    shortcutHint: 'Shift + S',
    accentColor: 'var(--vscode-jjView-dragSquash)',
    priority: 20,
    matches: (keys) => keys.shift && keys.s,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'squashCommit',
        payload: { sourceChangeId, targetChangeId: targetChangeId || '', mode: 'onto' },
    }),
};

export const DUPLICATE_MODIFIER: DragActionModifier = {
    id: 'duplicate',
    get label() {
        return t('Duplicate Onto Target');
    },
    get shortLabel() {
        return t('Duplicate');
    },
    get description() {
        return t('Duplicate source commit on top of target');
    },
    get badgeText() {
        return t('Duplicate onto target here');
    },
    shortcutHint: 'D',
    accentColor: 'var(--vscode-jjView-dragDuplicate)',
    priority: 10,
    matches: (keys) => keys.d,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'duplicateCommit',
        payload: targetChangeId ? { sourceChangeId, targetChangeId } : { sourceChangeId },
    }),
};

export const MERGE_MODIFIER: DragActionModifier = {
    id: 'merge',
    get label() {
        return t('Merge Revisions');
    },
    get shortLabel() {
        return t('Merge');
    },
    get description() {
        return t('Create new revision merging source & target');
    },
    get badgeText() {
        return t('Merge with target here');
    },
    shortcutHint: 'M',
    accentColor: 'var(--vscode-jjView-dragMerge)',
    priority: 10,
    matches: (keys) => keys.m,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'mergeCommit',
        payload: { sourceChangeId, targetChangeId: targetChangeId || '' },
    }),
};

export const INSERT_AFTER_REVISION_MODIFIER: DragActionModifier = {
    id: 'insert-after-revision',
    get label() {
        return t('Insert Revision After');
    },
    get shortLabel() {
        return t('Insert After');
    },
    get description() {
        return t('Insert revision after target (target descendants rebased onto source)');
    },
    get badgeText() {
        return t('Insert revision after here');
    },
    shortcutHint: 'A',
    accentColor: 'var(--vscode-jjView-dragRevision)',
    priority: 10,
    matches: (keys) => keys.a && !keys.shift,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'rebaseCommit',
        payload: {
            sourceChangeId,
            targetChangeId: targetChangeId || '',
            mode: 'revision',
            placement: 'after',
        },
    }),
};

export const INSERT_AFTER_BRANCH_MODIFIER: DragActionModifier = {
    id: 'insert-after-branch',
    get label() {
        return t('Insert Branch After');
    },
    get shortLabel() {
        return t('Insert Branch After');
    },
    get description() {
        return t('Insert branch after target (target descendants rebased onto source)');
    },
    get badgeText() {
        return t('Insert branch after here');
    },
    shortcutHint: 'Shift + A',
    accentColor: 'var(--vscode-jjView-dragBranch)',
    priority: 20,
    includesDescendants: true,
    matches: (keys) => keys.a && keys.shift,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'rebaseCommit',
        payload: {
            sourceChangeId,
            targetChangeId: targetChangeId || '',
            mode: 'source',
            placement: 'after',
        },
    }),
};

export const INSERT_BEFORE_REVISION_MODIFIER: DragActionModifier = {
    id: 'insert-before-revision',
    get label() {
        return t('Insert Revision Before');
    },
    get shortLabel() {
        return t('Insert Before');
    },
    get description() {
        return t('Insert revision before target (source inserted between target and its parents)');
    },
    get badgeText() {
        return t('Insert revision before here');
    },
    shortcutHint: 'B',
    accentColor: 'var(--vscode-jjView-dragRevision)',
    priority: 10,
    matches: (keys) => keys.b && !keys.shift,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'rebaseCommit',
        payload: {
            sourceChangeId,
            targetChangeId: targetChangeId || '',
            mode: 'revision',
            placement: 'before',
        },
    }),
};

export const INSERT_BEFORE_BRANCH_MODIFIER: DragActionModifier = {
    id: 'insert-before-branch',
    get label() {
        return t('Insert Branch Before');
    },
    get shortLabel() {
        return t('Insert Branch Before');
    },
    get description() {
        return t('Insert branch before target (source inserted between target and its parents)');
    },
    get badgeText() {
        return t('Insert branch before here');
    },
    shortcutHint: 'Shift + B',
    accentColor: 'var(--vscode-jjView-dragBranch)',
    priority: 20,
    includesDescendants: true,
    matches: (keys) => keys.b && keys.shift,
    buildMessagePayload: (sourceChangeId, targetChangeId) => ({
        type: 'rebaseCommit',
        payload: {
            sourceChangeId,
            targetChangeId: targetChangeId || '',
            mode: 'source',
            placement: 'before',
        },
    }),
};

const UNSORTED_MODIFIERS: DragActionModifier[] = [
    SQUASH_ONTO_MODIFIER,
    SQUASH_INTO_MODIFIER,
    INSERT_AFTER_BRANCH_MODIFIER,
    INSERT_AFTER_REVISION_MODIFIER,
    INSERT_BEFORE_BRANCH_MODIFIER,
    INSERT_BEFORE_REVISION_MODIFIER,
    DUPLICATE_MODIFIER,
    MERGE_MODIFIER,
    REBASE_REVISION_MODIFIER,
    REBASE_BRANCH_MODIFIER,
];

export const BUILT_IN_MODIFIERS: DragActionModifier[] = [...UNSORTED_MODIFIERS].sort((a, b) => b.priority - a.priority);

export function resolveActiveModifier(keys: PressedKeysState): DragActionModifier {
    for (const modifier of BUILT_IN_MODIFIERS) {
        if (modifier.matches(keys)) {
            return modifier;
        }
    }
    return REBASE_BRANCH_MODIFIER;
}
