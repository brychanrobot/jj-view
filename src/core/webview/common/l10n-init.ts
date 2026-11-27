/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { configureL10n, type L10nBundle } from '../../l10n';
import { initReactiveL10n } from '../../l10n/reactive.svelte';

function isStringRecord(value: unknown): value is Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    for (const entry of Object.values(value)) {
        if (typeof entry !== 'string') {
            return false;
        }
    }
    return true;
}

/**
 * Initializes localization in VS Code webviews from the `<html lang>` attribute
 * and the serialized `#__JJ_VIEW_L10N__` JSON script payload injected by `getWebviewHtml`.
 */
export function initWebviewL10n(): void {
    initReactiveL10n();
    if (typeof document === 'undefined') {
        return;
    }

    const locale = document.documentElement.lang || 'en';
    let bundle: L10nBundle = {};

    const bundleEl = document.getElementById('__JJ_VIEW_L10N__');
    if (bundleEl?.textContent) {
        try {
            const parsed: unknown = JSON.parse(bundleEl.textContent);
            if (isStringRecord(parsed)) {
                bundle = parsed;
            }
        } catch {
            // Fall back to empty bundle (English source strings) if malformed
        }
    }

    configureL10n({ locale, bundle });
}
