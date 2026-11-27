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
                navigatorLanguages: ['fr-FR', 'zh-CN'],
            }),
        ).toBe('zh-cn');

        expect(
            resolveWebLocale({
                queryLang: undefined,
                configuredLanguage: 'auto',
                navigatorLanguages: ['ja-JP'],
            }),
        ).toBe('en');
    });

    it('lazily loads zh-cn bundles and switches cleanly back to en', async () => {
        expect(getLocale()).toBe('en');
        expect(t('Settings')).toBe('Settings');
        expect(resolveManifestCommandTitle('%command.commit.title%')).toBe('Commit');

        await applyWebLocale('zh-cn');
        expect(getLocale()).toBe('zh-cn');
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
        expect(langSetting.enum).toEqual(['auto', 'en', 'zh-cn']);

        await applyWebLocale('zh-cn');
        expect(getLocalizedSettingCategory('Appearance')).toBe('外观');
        expect(getLocalizedSettingTitle(langSetting)).toBe('显示语言');
        expect(getLocalizedSettingDescription(langSetting)).toBe('独立 Web 应用的显示语言。');
        expect(getLocalizedEnumDescription(langSetting, 0)).toBe('自动检测浏览器语言');
    });
});
