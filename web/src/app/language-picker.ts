/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getLocale, normalizeLocale, t } from '../../../src/core/l10n';
import type { WebHostEnvironment } from '../host/web-host-environment';
import { LANGUAGE_SETTING_KEY, LOCALE_OPTIONS } from '../l10n/locale-loader';
import type { QuickInputService } from '../quick-input/quick-input-service';

/**
 * Opens a QuickPick allowing the user to switch the standalone display language.
 */
export async function openLanguagePicker(
    activeQuickInput: QuickInputService,
    webHostEnv: WebHostEnvironment,
): Promise<void> {
    const rawConfigured = webHostEnv.config.get<string>(LANGUAGE_SETTING_KEY) || 'auto';
    const normalizedConfigured =
        rawConfigured.trim().toLowerCase() === 'auto' ? 'auto' : normalizeLocale(rawConfigured);
    const currentEffective = getLocale();

    const items = LOCALE_OPTIONS.map((opt) => {
        const localizedName =
            opt.value === 'auto'
                ? t('Auto (Browser Language)')
                : opt.value === 'en'
                  ? t('English')
                  : t('Simplified Chinese');
        const isCurrent = normalizedConfigured === opt.value;
        return {
            id: opt.value,
            label: opt.value === 'auto' ? localizedName : opt.nativeLabel,
            description: opt.value === 'auto' ? t('Current: {0}', currentEffective) : localizedName,
            iconClass: isCurrent ? 'codicon codicon-check' : undefined,
        };
    });

    const activeItem = items.find((item) => item.id === normalizedConfigured) ?? items[0];

    const selected = await activeQuickInput.showQuickPick(items, {
        title: t('Select Display Language'),
        placeHolder: t('Select display language'),
        matchOnDescription: true,
        activeItem,
    });

    if (selected) {
        await webHostEnv.config.update(LANGUAGE_SETTING_KEY, selected.id);
    }
}
