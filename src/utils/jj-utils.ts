/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from '../core/l10n';

/**
 * Converts a JJ Change-Id (reverse hex, k-z) to standard Hex (0-f).
 * JJ uses 'z' for 0, 'y' for 1, ..., 'k' for 15.
 */
export function convertJjChangeIdToHex(jjChangeId: string): string {
    const baseId = jjChangeId.split('/')[0];
    let result = '';
    for (let i = 0; i < baseId.length; i++) {
        const charCode = baseId.charCodeAt(i);
        // Ensure char is within range k-z (107-122)
        if (charCode >= 107 && charCode <= 122) {
            const val = 122 - charCode;
            result += val.toString(16);
        } else {
            throw new Error(`Invalid character '${baseId[i]}' in JJ Change-Id: ${jjChangeId}`);
        }
    }
    return result;
}

/**
 * Shortens a change ID to at least minLen characters.
 * If changeId is shorter than minLen, it returns the full ID.
 */
export function shortenChangeId(changeId: string, minLen: number): string {
    if (!changeId) {
        return '';
    }
    return changeId.substring(0, Math.max(minLen, 0));
}

/**
 * Calculates the total length of the change ID to display,
 * respecting the unique prefix and the configured minimum length.
 */
export function getChangeIdDisplayLength(shortestId: string | undefined, minLen: number): number {
    return Math.max(minLen, shortestId?.length || 0);
}

/**
 * Formats a change ID for display using the unique prefix if available and the configured minimum length.
 */
export function formatDisplayChangeId(changeId: string, shortestId: string | undefined, minLen: number): string {
    const displayLen = getChangeIdDisplayLength(shortestId, minLen);
    return shortenChangeId(changeId, displayLen);
}
/**
 * Formats a title for the commit details tab.
 * Shortens the UUID part and appends the offset if divergent.
 */
export function formatCommitTitle(
    commit: { change_id: string; change_id_shortest?: string; is_divergent?: boolean; change_id_offset?: number },
    minLen: number,
): string {
    const displayLen = Math.max(minLen, commit.change_id_shortest?.length || 0);
    const shortId = commit.change_id.substring(0, displayLen);
    const offsetSuffix = commit.is_divergent ? `⧸${commit.change_id_offset}` : '';
    return t('Commit: {0}', `${shortId}${offsetSuffix}`);
}

/**
 * Checks if a commit can be squashed (i.e. is mutable, has exactly one parent, and that parent is mutable).
 */
export function canSquashCommit(commit: { is_immutable?: boolean; parents?: { is_immutable?: boolean }[] }): boolean {
    return !commit.is_immutable && !!commit.parents && commit.parents.length === 1 && !commit.parents[0].is_immutable;
}

/**
 * Checks if a commit is mutable (not immutable).
 */
export function isMutableCommit(commit: { is_immutable?: boolean }): boolean {
    return !commit.is_immutable;
}

/**
 * Checks if a commit is the repository root commit (`root()`).
 */
export function isRootCommit(commit: { is_root?: boolean }): boolean {
    return Boolean(commit.is_root);
}

/**
 * Checks if a commit has any mutable parent (allowing absorb).
 */
export function canAbsorbCommit(commit: { parents?: { is_immutable?: boolean }[] }): boolean {
    return !!commit.parents && commit.parents.some((p) => !p.is_immutable);
}
