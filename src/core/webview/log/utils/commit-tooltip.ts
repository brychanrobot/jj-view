/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRootCommit } from '../../../../utils/jj-utils';
import type { JjLogEntry } from '../../../jj-types';
import { t } from '../../../l10n';
import { getPersonDisplayStrings } from '../../common/utils/person-utils';

/**
 * Converts alphanumeric characters to Mathematical Sans-Serif Bold Unicode glyphs.
 * Non-alphanumeric characters remain untouched.
 */
export function toUnicodeSansBold(text: string): string {
    let result = '';
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 65 && code <= 90) {
            // A-Z
            result += String.fromCodePoint(0x1d5d4 + (code - 65));
        } else if (code >= 97 && code <= 122) {
            // a-z
            result += String.fromCodePoint(0x1d5ee + (code - 97));
        } else if (code >= 48 && code <= 57) {
            // 0-9
            result += String.fromCodePoint(0x1d7ec + (code - 48));
        } else {
            result += text[i];
        }
    }
    return result;
}

/**
 * Converts Mathematical Sans-Serif Bold Unicode glyphs back to standard ASCII characters.
 */
export function fromUnicodeSansBold(text: string): string {
    let result = '';
    for (const char of text) {
        const code = char.codePointAt(0) ?? 0;
        if (code >= 0x1d5d4 && code <= 0x1d5ed) {
            // A-Z
            result += String.fromCharCode(65 + (code - 0x1d5d4));
        } else if (code >= 0x1d5ee && code <= 0x1d607) {
            // a-z
            result += String.fromCharCode(97 + (code - 0x1d5ee));
        } else if (code >= 0x1d7ec && code <= 0x1d7f5) {
            // 0-9
            result += String.fromCharCode(48 + (code - 0x1d7ec));
        } else {
            result += char;
        }
    }
    return result;
}

/**
 * Converts alphanumeric characters to Mathematical Sans-Serif Regular Unicode glyphs.
 * Non-alphanumeric characters remain untouched.
 */
export function toUnicodeSansRegular(text: string): string {
    let result = '';
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 65 && code <= 90) {
            // A-Z
            result += String.fromCodePoint(0x1d5a0 + (code - 65));
        } else if (code >= 97 && code <= 122) {
            // a-z
            result += String.fromCodePoint(0x1d5ba + (code - 97));
        } else if (code >= 48 && code <= 57) {
            // 0-9
            result += String.fromCodePoint(0x1d7e2 + (code - 48));
        } else {
            result += text[i];
        }
    }
    return result;
}

/**
 * Converts Mathematical Sans-Serif Regular Unicode glyphs back to standard ASCII characters.
 */
export function fromUnicodeSansRegular(text: string): string {
    let result = '';
    for (const char of text) {
        const code = char.codePointAt(0) ?? 0;
        if (code >= 0x1d5a0 && code <= 0x1d5b9) {
            // A-Z
            result += String.fromCharCode(65 + (code - 0x1d5a0));
        } else if (code >= 0x1d5ba && code <= 0x1d5d3) {
            // a-z
            result += String.fromCharCode(97 + (code - 0x1d5ba));
        } else if (code >= 0x1d7e2 && code <= 0x1d7eb) {
            // 0-9
            result += String.fromCharCode(48 + (code - 0x1d7e2));
        } else {
            result += char;
        }
    }
    return result;
}

export const DIVIDER = '────────────────';

/**
 * Formats a rich, multi-line native title tooltip for a JJ commit revision.
 * Uses small caps labels, Mathematical Sans-Serif bold shortest change ID prefix,
 * Mathematical Sans-Serif regular hashes, relative timestamps, and short divider.
 */
export function formatCommitTooltip(commit: JjLogEntry): string {
    const lines: string[] = [];
    const HASH_DISPLAY_LENGTH = 10;

    // Change ID
    const truncatedChangeId = commit.change_id.slice(0, HASH_DISPLAY_LENGTH);
    let formattedChangeId = toUnicodeSansRegular(truncatedChangeId);
    if (commit.change_id_shortest && commit.change_id.startsWith(commit.change_id_shortest)) {
        const prefix = commit.change_id_shortest;
        if (prefix.length < truncatedChangeId.length) {
            const rest = truncatedChangeId.slice(prefix.length);
            formattedChangeId = `${toUnicodeSansBold(prefix)}${toUnicodeSansRegular(rest)}`;
        } else {
            formattedChangeId = toUnicodeSansBold(truncatedChangeId);
        }
    }
    lines.push(t('ᴄʜᴀɴɢᴇ: {0}', formattedChangeId));

    // Commit ID
    const truncatedCommitId = commit.commit_id.slice(0, HASH_DISPLAY_LENGTH);
    lines.push(t('ᴄᴏᴍᴍɪᴛ: {0}', toUnicodeSansRegular(truncatedCommitId)));

    const isRoot = isRootCommit(commit);

    // Date (Author or Committer timestamp)
    const person = commit.author || commit.committer;
    if (!isRoot && person?.timestamp) {
        const { relTime, fullTime } = getPersonDisplayStrings(person);
        lines.push(t('ᴅᴀᴛᴇ: {0} ({1})', relTime, fullTime));
    }

    // Bookmarks, Tags, Working Copies
    if (commit.bookmarks && commit.bookmarks.length > 0) {
        const bms = commit.bookmarks.map((b) => (b.remote ? `${b.name}@${b.remote}` : b.name)).join(', ');
        lines.push(t('ʙᴏᴏᴋᴍᴀʀᴋs: {0}', bms));
    }
    if (commit.tags && commit.tags.length > 0) {
        lines.push(t('ᴛᴀɢs: {0}', commit.tags.join(', ')));
    }
    if (commit.working_copies && commit.working_copies.length > 0) {
        lines.push(t('ᴡᴏʀᴋsᴘᴀᴄᴇs: {0}', commit.working_copies.join(', ')));
    }

    // Divider
    lines.push(DIVIDER);

    // Description
    const desc = isRoot ? 'root()' : commit.description.trim() || t('(no description)');
    lines.push(desc);

    return lines.join('\n');
}
