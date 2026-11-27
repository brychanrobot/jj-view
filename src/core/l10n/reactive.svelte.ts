/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { onDidChangeLocale, setL10nReactiveHook } from './index';

let rawVersion = 0;
let localeVersion = $state(0);
let initialized = false;

/**
 * Wires `t()`, `tWithComment()`, `tNls()`, and `getLocale()` into Svelte 5's
 * reactive signal graph so UI components re-render immediately on locale change.
 * Safe to call multiple times (idempotent).
 */
export function initReactiveL10n(): void {
    if (initialized) {
        return;
    }
    initialized = true;
    onDidChangeLocale(() => {
        // Increment a non-reactive counter before assigning so firing inside an
        // effect never reads `localeVersion` and triggers self-invalidation loops.
        localeVersion = ++rawVersion;
    });
    setL10nReactiveHook(() => {
        void localeVersion;
    });
}
