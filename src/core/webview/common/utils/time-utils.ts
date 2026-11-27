/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getLocale, t } from '../../../l10n';

export function getRelativeTimeString(timestamp: string | number, now: number = Date.now()): string {
    const time = typeof timestamp === 'number' ? timestamp : new Date(timestamp).getTime();
    if (Number.isNaN(time)) {
        return String(timestamp);
    }

    // If we assume a year is 365.25 days:
    const SECONDS_PER_YEAR = 365.25 * 24 * 60 * 60;
    const SECONDS_PER_MONTH = SECONDS_PER_YEAR / 12;

    const diffMs = now - time;
    // This function only works for timestamps in the past.
    if (diffMs > -5000 && diffMs < 0) {
        return t('just now');
    }
    if (diffMs <= -5000) {
        return typeof timestamp === 'number' ? new Date(timestamp).toLocaleString(getLocale()) : timestamp;
    }

    // Display a single unit of time from seconds to years.
    const seconds = Math.floor(diffMs / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    const weeks = Math.floor(days / 7);
    const months = Math.floor(seconds / SECONDS_PER_MONTH);
    const years = Math.floor(seconds / SECONDS_PER_YEAR);
    const units: Array<[number, (n: number) => string, (n: number) => string]> = [
        [years, (n) => t('{0} year ago', n), (n) => t('{0} years ago', n)],
        [months, (n) => t('{0} month ago', n), (n) => t('{0} months ago', n)],
        [weeks, (n) => t('{0} week ago', n), (n) => t('{0} weeks ago', n)],
        [days, (n) => t('{0} day ago', n), (n) => t('{0} days ago', n)],
        [hours, (n) => t('{0} hour ago', n), (n) => t('{0} hours ago', n)],
        [minutes, (n) => t('{0} minute ago', n), (n) => t('{0} minutes ago', n)],
        [seconds, (n) => t('{0} second ago', n), (n) => t('{0} seconds ago', n)],
    ];
    for (const [count, singular, plural] of units) {
        if (count > 0) {
            return count > 1 ? plural(count) : singular(count);
        }
    }
    return t('just now');
}
