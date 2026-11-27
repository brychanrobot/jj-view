/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Event, EventEmitter } from '../host/events';

export type L10nArg = string | number | boolean;
export type L10nBundle = Readonly<Record<string, string>>;

export interface L10nSnapshot {
    readonly locale: string;
    readonly bundle: L10nBundle;
}

export interface ConfigureL10nOptions {
    readonly locale: string;
    readonly bundle?: L10nBundle;
    readonly nlsBundle?: L10nBundle;
    readonly defaultNlsBundle?: L10nBundle;
    readonly translator?: (message: string, args: readonly L10nArg[]) => string;
    readonly translatorWithComment?: (message: string, comment: string, args: readonly L10nArg[]) => string;
}

let currentLocale = 'en';
let currentBundle: L10nBundle = {};
let currentNlsBundle: L10nBundle = {};
let defaultNlsBundle: L10nBundle = {};
let customTranslator: ((message: string, args: readonly L10nArg[]) => string) | undefined;
let customTranslatorWithComment: ((message: string, comment: string, args: readonly L10nArg[]) => string) | undefined;
let reactiveReadHook: (() => void) | undefined;

const onDidChangeLocaleEmitter = new EventEmitter<string>();
export const onDidChangeLocale: Event<string> = onDidChangeLocaleEmitter.event;

/**
 * Formats positional `{0}`, `{1}`, ... placeholders in a single pass so
 * substituted argument values containing `{0}` are never re-interpolated.
 */
export function formatMessage(template: string, args: readonly L10nArg[]): string {
    if (args.length === 0) {
        return template;
    }
    return template.replace(/\{(\d+)\}/g, (match, idxStr: string) => {
        const idx = Number(idxStr);
        if (idx >= 0 && idx < args.length) {
            return String(args[idx]);
        }
        return match;
    });
}

/**
 * Normalizes a BCP-47 / VS Code locale string (e.g. `zh_CN`, `zh-Hans`, `en-US`)
 * into canonical lowercase form (`zh-cn`, `zh-tw`, `en-us`, etc.).
 */
export function normalizeLocale(raw: string): string {
    const cleaned = raw.trim().toLowerCase().replace(/_/g, '-');
    if (!cleaned) {
        return '';
    }
    if (
        cleaned === 'zh' ||
        cleaned === 'zh-cn' ||
        cleaned.startsWith('zh-cn-') ||
        cleaned === 'zh-sg' ||
        cleaned.startsWith('zh-sg-') ||
        cleaned === 'zh-hans' ||
        cleaned.startsWith('zh-hans-')
    ) {
        return 'zh-cn';
    }
    if (
        cleaned === 'zh-tw' ||
        cleaned.startsWith('zh-tw-') ||
        cleaned === 'zh-hk' ||
        cleaned.startsWith('zh-hk-') ||
        cleaned === 'zh-mo' ||
        cleaned.startsWith('zh-mo-') ||
        cleaned === 'zh-hant' ||
        cleaned.startsWith('zh-hant-')
    ) {
        return 'zh-tw';
    }
    return cleaned;
}

/**
 * Resolves the first matching locale from `preferred` against `supported`,
 * walking subtags right-to-left and supporting base-to-regional fallback
 * (e.g. `pt` -> `pt-br`) before defaulting to `'en'`.
 */
export function resolveSupportedLocale<T extends string>(
    preferred: readonly string[],
    supported: readonly T[],
): T | 'en' {
    const supportedMap = new Map<string, T>();
    const baseRegionFallback = new Map<string, T>();
    for (const candidate of supported) {
        const norm = normalizeLocale(candidate);
        if (!norm) {
            continue;
        }
        if (!supportedMap.has(norm)) {
            supportedMap.set(norm, candidate);
        }
        const dashIdx = norm.indexOf('-');
        if (dashIdx > 0) {
            const base = norm.slice(0, dashIdx);
            if (!baseRegionFallback.has(base)) {
                baseRegionFallback.set(base, candidate);
            }
        }
    }

    for (const rawPref of preferred) {
        const norm = normalizeLocale(rawPref);
        if (!norm) {
            continue;
        }
        let probe = norm;
        while (probe.length > 0) {
            const match = supportedMap.get(probe);
            if (match) {
                return match;
            }
            const lastDash = probe.lastIndexOf('-');
            if (lastDash <= 0) {
                break;
            }
            probe = probe.slice(0, lastDash);
        }
        const regionMatch = baseRegionFallback.get(probe);
        if (regionMatch) {
            return regionMatch;
        }
    }

    return supportedMap.get('en') ?? supported[0] ?? 'en';
}

/**
 * Translates a message using the active bundle or host translator, substituting
 * positional `{0}`, `{1}`, ... arguments.
 */
export function t(message: string, ...args: L10nArg[]): string {
    reactiveReadHook?.();
    if (customTranslator) {
        return customTranslator(message, args);
    }
    const localized = Object.hasOwn(currentBundle, message) ? currentBundle[message] : message;
    return formatMessage(localized, args);
}

/**
 * Translates a message disambiguated with a translator comment (`message/comment` key
 * in VS Code l10n bundles), falling back to plain `message` if not overridden.
 */
export function tWithComment(message: string, comment: string, ...args: L10nArg[]): string {
    reactiveReadHook?.();
    if (customTranslatorWithComment) {
        return customTranslatorWithComment(message, comment, args);
    }
    if (customTranslator) {
        return customTranslator(message, args);
    }
    const compositeKey = `${message}/${comment}`;
    const localized = Object.hasOwn(currentBundle, compositeKey)
        ? currentBundle[compositeKey]
        : Object.hasOwn(currentBundle, message)
          ? currentBundle[message]
          : message;
    return formatMessage(localized, args);
}

/**
 * Resolves a manifest `package.nls*.json` key, falling back to `defaultNlsBundle`,
 * `fallback`, or finally `key`.
 */
export function tNls(key: string, fallback?: string): string {
    reactiveReadHook?.();
    if (Object.hasOwn(currentNlsBundle, key)) {
        return currentNlsBundle[key];
    }
    if (Object.hasOwn(defaultNlsBundle, key)) {
        return defaultNlsBundle[key];
    }
    return fallback ?? key;
}

/**
 * Configures the active localization state and notifies listeners.
 */
export function configureL10n(options: ConfigureL10nOptions): void {
    const normalized = normalizeLocale(options.locale);
    currentLocale = normalized || 'en';
    currentBundle = options.bundle ?? {};
    currentNlsBundle = options.nlsBundle ?? {};
    if (options.defaultNlsBundle !== undefined) {
        defaultNlsBundle = options.defaultNlsBundle;
    }
    customTranslator = options.translator;
    customTranslatorWithComment = options.translatorWithComment;
    onDidChangeLocaleEmitter.fire(currentLocale);
}

/**
 * Sets the baseline English `package.nls.json` map used as fallback by `tNls`.
 */
export function setDefaultNlsBundle(bundle: L10nBundle): void {
    defaultNlsBundle = bundle;
}

/**
 * Returns the active normalized locale (reactive when called inside Svelte).
 */
export function getLocale(): string {
    reactiveReadHook?.();
    return currentLocale;
}

/**
 * Returns a non-reactive snapshot of the current locale and bundle for HTML/IPC injection.
 */
export function getL10nSnapshot(): L10nSnapshot {
    return {
        locale: currentLocale,
        bundle: currentBundle,
    };
}

/**
 * Registers a hook invoked on string lookups (used by Svelte 5 reactive bindings).
 */
export function setL10nReactiveHook(hook: (() => void) | undefined): void {
    reactiveReadHook = hook;
}

/**
 * Resets localization state back to default English. Intended for tests.
 */
export function resetL10n(): void {
    currentLocale = 'en';
    currentBundle = {};
    currentNlsBundle = {};
    defaultNlsBundle = {};
    customTranslator = undefined;
    customTranslatorWithComment = undefined;
    onDidChangeLocaleEmitter.fire(currentLocale);
}
