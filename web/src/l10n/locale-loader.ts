/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import defaultNlsJson from '../../../package.nls.json';
import {
    configureL10n,
    type L10nBundle,
    normalizeLocale,
    resolveSupportedLocale,
    t,
    tNls,
} from '../../../src/core/l10n';

export const SUPPORTED_LOCALES = ['en', 'zh-cn', 'zh-tw', 'ja', 'ko', 'de', 'es', 'fr', 'pt-br'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export type LanguagePreference = 'auto' | SupportedLocale;

export const LANGUAGE_SETTING_KEY = 'appearance.language';

export const LOCALE_OPTIONS: ReadonlyArray<{
    readonly value: LanguagePreference;
    readonly nativeLabel: string;
}> = [
    { value: 'auto', nativeLabel: 'Auto (Browser Language)' },
    { value: 'en', nativeLabel: 'English (en)' },
    { value: 'zh-cn', nativeLabel: '简体中文 (zh-cn)' },
    { value: 'zh-tw', nativeLabel: '繁體中文 (zh-tw)' },
    { value: 'ja', nativeLabel: '日本語 (ja)' },
    { value: 'ko', nativeLabel: '한국어 (ko)' },
    { value: 'de', nativeLabel: 'Deutsch (de)' },
    { value: 'es', nativeLabel: 'Español (es)' },
    { value: 'fr', nativeLabel: 'Français (fr)' },
    { value: 'pt-br', nativeLabel: 'Português (Brasil) (pt-br)' },
];

export interface ResolveWebLocaleOptions {
    readonly queryLang?: string | null;
    readonly configuredLanguage?: string | null;
    readonly navigatorLanguages?: readonly string[];
}

const NLS_KEY_PATTERN = /^%([^%]+)%$/;

let applySeq = 0;

/**
 * Resolves the effective UI locale from `?lang=`, saved configuration, and
 * browser language preferences.
 */
export function resolveWebLocale(options: ResolveWebLocaleOptions = {}): SupportedLocale {
    const candidates: string[] = [];

    const queryLang = options.queryLang?.trim();
    if (queryLang) {
        candidates.push(queryLang);
    }

    const configured = options.configuredLanguage?.trim();
    if (configured && configured.toLowerCase() !== 'auto') {
        candidates.push(configured);
    }

    if (options.navigatorLanguages) {
        for (const lang of options.navigatorLanguages) {
            if (lang.trim()) {
                candidates.push(lang);
            }
        }
    }

    return resolveSupportedLocale(candidates, SUPPORTED_LOCALES);
}

/**
 * Reads preferred browser languages when running in a browser context.
 */
export function getBrowserLanguages(): readonly string[] {
    if (typeof navigator === 'undefined') {
        return [];
    }
    if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
        return navigator.languages;
    }
    return navigator.language ? [navigator.language] : [];
}

async function loadLocaleBundles(locale: SupportedLocale): Promise<{ bundle: L10nBundle; nlsBundle: L10nBundle }> {
    switch (locale) {
        case 'zh-cn': {
            const [l10nMod, nlsMod] = await Promise.all([
                import('../../../l10n/bundle.l10n.zh-cn.json'),
                import('../../../package.nls.zh-cn.json'),
            ]);
            return { bundle: l10nMod.default, nlsBundle: nlsMod.default };
        }
        case 'zh-tw': {
            const [l10nMod, nlsMod] = await Promise.all([
                import('../../../l10n/bundle.l10n.zh-tw.json'),
                import('../../../package.nls.zh-tw.json'),
            ]);
            return { bundle: l10nMod.default, nlsBundle: nlsMod.default };
        }
        case 'ja': {
            const [l10nMod, nlsMod] = await Promise.all([
                import('../../../l10n/bundle.l10n.ja.json'),
                import('../../../package.nls.ja.json'),
            ]);
            return { bundle: l10nMod.default, nlsBundle: nlsMod.default };
        }
        case 'ko': {
            const [l10nMod, nlsMod] = await Promise.all([
                import('../../../l10n/bundle.l10n.ko.json'),
                import('../../../package.nls.ko.json'),
            ]);
            return { bundle: l10nMod.default, nlsBundle: nlsMod.default };
        }
        case 'de': {
            const [l10nMod, nlsMod] = await Promise.all([
                import('../../../l10n/bundle.l10n.de.json'),
                import('../../../package.nls.de.json'),
            ]);
            return { bundle: l10nMod.default, nlsBundle: nlsMod.default };
        }
        case 'es': {
            const [l10nMod, nlsMod] = await Promise.all([
                import('../../../l10n/bundle.l10n.es.json'),
                import('../../../package.nls.es.json'),
            ]);
            return { bundle: l10nMod.default, nlsBundle: nlsMod.default };
        }
        case 'fr': {
            const [l10nMod, nlsMod] = await Promise.all([
                import('../../../l10n/bundle.l10n.fr.json'),
                import('../../../package.nls.fr.json'),
            ]);
            return { bundle: l10nMod.default, nlsBundle: nlsMod.default };
        }
        case 'pt-br': {
            const [l10nMod, nlsMod] = await Promise.all([
                import('../../../l10n/bundle.l10n.pt-br.json'),
                import('../../../package.nls.pt-br.json'),
            ]);
            return { bundle: l10nMod.default, nlsBundle: nlsMod.default };
        }
        case 'en':
            return {
                bundle: {},
                nlsBundle: defaultNlsJson,
            };
    }
}

/**
 * Returns the localized display name for a user-selectable language preference.
 */
export function getLocalizedLanguagePreferenceLabel(preference: LanguagePreference): string {
    switch (preference) {
        case 'auto':
            return t('Auto (Browser Language)');
        case 'en':
            return t('English');
        case 'zh-cn':
            return t('Simplified Chinese');
        case 'zh-tw':
            return t('Traditional Chinese');
        case 'ja':
            return t('Japanese');
        case 'ko':
            return t('Korean');
        case 'de':
            return t('German');
        case 'es':
            return t('Spanish');
        case 'fr':
            return t('French');
        case 'pt-br':
            return t('Portuguese (Brazil)');
    }
}

/**
 * Lazily loads the locale bundle and applies it to the core l10n runtime.
 * Uses a monotonic sequence counter so out-of-order loads cannot overwrite
 * a newer locale selection.
 */
export async function applyWebLocale(rawLocale: string): Promise<SupportedLocale> {
    const target = resolveSupportedLocale([normalizeLocale(rawLocale)], SUPPORTED_LOCALES);
    const seq = ++applySeq;

    const { bundle, nlsBundle } = await loadLocaleBundles(target);
    if (seq !== applySeq) {
        return target;
    }

    configureL10n({
        locale: target,
        bundle,
        nlsBundle,
        defaultNlsBundle: defaultNlsJson,
    });

    if (typeof document !== 'undefined') {
        document.documentElement.lang = target;
    }

    return target;
}

/**
 * Resolves a manifest `%key%` command title reactively and strips any
 * self-referential application prefix for standalone web surfaces.
 */
export function resolveManifestCommandTitle(rawTitle: string): string {
    const nlsMatch = rawTitle.match(NLS_KEY_PATTERN);
    if (!nlsMatch) {
        return rawTitle.replace(/^jj\s*view:\s*/i, '');
    }
    const key = nlsMatch[1];
    const fallback = Object.hasOwn(defaultNlsJson, key) ? (defaultNlsJson as Record<string, string>)[key] : rawTitle;
    const resolved = tNls(key, fallback);
    return resolved.replace(/^jj\s*view:\s*/i, '');
}
