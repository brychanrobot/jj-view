/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export function isMacBrowser(): boolean {
    if (typeof navigator === 'undefined') {
        return false;
    }
    if (typeof navigator.platform === 'string' && navigator.platform.toUpperCase().includes('MAC')) {
        return true;
    }
    return typeof navigator.userAgent === 'string' && /Macintosh|Mac OS X/i.test(navigator.userAgent);
}
