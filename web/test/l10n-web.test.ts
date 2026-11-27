/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { getLocale, resetL10n, t } from '../../src/core/l10n';
import { applyWebLocale, resolveManifestCommandTitle, resolveWebLocale } from '../src/l10n/locale-loader';
import { DEFAULT_PACKAGE_JSON_CONTRIBUTES } from '../src/menu/default-menus';
import {
    ALL_SETTINGS,
    filterSettings,
    getLocalizedEnumDescription,
    getLocalizedSettingCategory,
    getLocalizedSettingDescription,
    getLocalizedSettingTitle,
} from '../src/settings/settings-schema';

describe('Web Host Localization', () => {
    afterEach(async () => {
        resetL10n();
        await applyWebLocale('en');
    });

    it('resolves locale precedence: query > saved setting (excluding auto) > navigator > en', () => {
        expect(
            resolveWebLocale({
                queryLang: 'zh_CN',
                configuredLanguage: 'en',
                navigatorLanguages: ['en-US'],
            }),
        ).toBe('zh-cn');

        expect(
            resolveWebLocale({
                queryLang: undefined,
                configuredLanguage: 'zh-Hans-CN',
                navigatorLanguages: ['en-US'],
            }),
        ).toBe('zh-cn');

        expect(
            resolveWebLocale({
                queryLang: undefined,
                configuredLanguage: 'auto',
                navigatorLanguages: ['it-IT', 'zh-CN'],
            }),
        ).toBe('zh-cn');

        expect(
            resolveWebLocale({
                queryLang: undefined,
                configuredLanguage: 'auto',
                navigatorLanguages: ['it-IT'],
            }),
        ).toBe('en');

        expect(resolveWebLocale({ navigatorLanguages: ['pt'] })).toBe('pt-br');
        expect(resolveWebLocale({ navigatorLanguages: ['zh-HK'] })).toBe('zh-tw');
        expect(resolveWebLocale({ navigatorLanguages: ['de-AT'] })).toBe('de');
        expect(resolveWebLocale({ navigatorLanguages: ['ja-JP'] })).toBe('ja');
        expect(resolveWebLocale({ navigatorLanguages: ['ko-KR'] })).toBe('ko');
        expect(resolveWebLocale({ navigatorLanguages: ['es-MX'] })).toBe('es');
        expect(resolveWebLocale({ navigatorLanguages: ['fr-CA'] })).toBe('fr');
    });

    it('lazily loads all 8 translated locales and switches cleanly back to en', async () => {
        expect(getLocale()).toBe('en');
        expect(t('Settings')).toBe('Settings');
        expect(resolveManifestCommandTitle('%command.commit.title%')).toBe('Commit');

        const expectedByLocale = [
            { locale: 'zh-cn', settings: '设置', sync: '同步' },
            { locale: 'zh-tw', settings: '設定', sync: '同步' },
            { locale: 'ja', settings: '設定', sync: '同期' },
            { locale: 'ko', settings: '설정', sync: '동기화' },
            { locale: 'de', settings: 'Einstellungen', sync: 'Synchronisieren' },
            { locale: 'es', settings: 'Configuración', sync: 'Sincronizar' },
            { locale: 'fr', settings: 'Paramètres', sync: 'Synchroniser' },
            { locale: 'pt-br', settings: 'Configurações', sync: 'Sincronizar' },
        ] as const;

        for (const expected of expectedByLocale) {
            await applyWebLocale(expected.locale);
            expect(getLocale()).toBe(expected.locale);
            expect(t('Settings')).toBe(expected.settings);
            expect(resolveManifestCommandTitle('%command.sync.title%')).toBe(expected.sync);
        }

        await applyWebLocale('zh-cn');
        expect(t('Settings')).toBe('设置');
        expect(resolveManifestCommandTitle('%command.commit.title%')).toBe('提交');

        const commitCmd = DEFAULT_PACKAGE_JSON_CONTRIBUTES.commands?.find((c) => c.command === 'jj-view.commit');
        expect(commitCmd?.title).toBe('提交');

        await applyWebLocale('en');
        expect(getLocale()).toBe('en');
        expect(t('Settings')).toBe('Settings');
        expect(commitCmd?.title).toBe('Commit');
    });

    it('guards against out-of-order async locale applications', async () => {
        const first = applyWebLocale('zh-cn');
        const second = applyWebLocale('en');
        await Promise.all([first, second]);

        expect(getLocale()).toBe('en');
        expect(t('Settings')).toBe('Settings');
    });

    it('exposes appearance.language setting and localized setting metadata', async () => {
        const langSetting = ALL_SETTINGS.find((s) => s.key === 'appearance.language');
        expect(langSetting).toBeDefined();
        if (!langSetting) {
            throw new Error('Expected appearance.language setting to exist');
        }
        expect(langSetting.default).toBe('auto');
        expect(langSetting.enum).toEqual(['auto', 'en', 'zh-cn', 'zh-tw', 'ja', 'ko', 'de', 'es', 'fr', 'pt-br']);

        await applyWebLocale('zh-cn');
        expect(getLocalizedSettingCategory('Appearance')).toBe('外观');
        expect(getLocalizedSettingTitle(langSetting)).toBe('显示语言');
        expect(getLocalizedSettingDescription(langSetting)).toBe('独立 Web 应用的显示语言。');
        expect(getLocalizedEnumDescription(langSetting, 0)).toBe('自动（浏览器语言）');

        expect(filterSettings(ALL_SETTINGS, '显示语言').some((s) => s.key === 'appearance.language')).toBe(true);

        await applyWebLocale('de');
        expect(filterSettings(ALL_SETTINGS, 'anzeigesprache').some((s) => s.key === 'appearance.language')).toBe(true);
    });

    it('handles resolveManifestCommandTitle edge cases and strips self-referential prefixes', () => {
        expect(resolveManifestCommandTitle('JJ View: Custom Command')).toBe('Custom Command');
        expect(resolveManifestCommandTitle('jj view: Lowercase Prefix')).toBe('Lowercase Prefix');
        expect(resolveManifestCommandTitle('%missing.manifest.key%')).toBe('%missing.manifest.key%');
        expect(resolveManifestCommandTitle('%toString%')).toBe('%toString%');
    });
});
