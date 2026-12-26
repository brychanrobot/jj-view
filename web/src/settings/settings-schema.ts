/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { t, tNls } from '../../../src/core/l10n';
import { getLocalizedLanguagePreferenceLabel, LOCALE_OPTIONS } from '../l10n/locale-loader';
import { PACKAGE_SETTINGS, type SettingDefinition } from './package-settings.generated';

export type { SettingDefinition };

export const AVAILABLE_THEMES = [
    // Pierre Themes (10)
    'pierre-dark-soft',
    'pierre-dark',
    'pierre-dark-vibrant',
    'pierre-dark-protanopia-deuteranopia',
    'pierre-dark-tritanopia',
    'pierre-light-soft',
    'pierre-light',
    'pierre-light-vibrant',
    'pierre-light-protanopia-deuteranopia',
    'pierre-light-tritanopia',
    // Shiki Dark Themes (22)
    'github-dark',
    'github-dark-dimmed',
    'catppuccin-mocha',
    'catppuccin-macchiato',
    'catppuccin-frappe',
    'dracula',
    'dracula-soft',
    'tokyo-night',
    'nord',
    'one-dark-pro',
    'solarized-dark',
    'monokai',
    'ayu-dark',
    'ayu-mirage',
    'vesper',
    'poimandres',
    'rose-pine',
    'rose-pine-moon',
    'everforest-dark',
    'gruvbox-dark-medium',
    'kanagawa-wave',
    'night-owl',
    // Shiki Light Themes (10)
    'github-light',
    'github-light-default',
    'catppuccin-latte',
    'one-light',
    'solarized-light',
    'rose-pine-dawn',
    'everforest-light',
    'gruvbox-light-medium',
    'vitesse-light',
    'light-plus',
] as const;

export type AvailableTheme = (typeof AVAILABLE_THEMES)[number];

// Alias for backwards compatibility
export const PIERRE_THEMES = AVAILABLE_THEMES;
export type PierreTheme = AvailableTheme;

export const THEME_DESCRIPTIONS: readonly string[] = [
    // Pierre Themes
    'Pierre Dark Soft (Recommended - softer contrast canvas)',
    'Pierre Dark (Standard dark theme)',
    'Pierre Dark Vibrant (Vibrant accents)',
    'Pierre Dark Protanopia/Deuteranopia (Red-green accessible)',
    'Pierre Dark Tritanopia (Blue-yellow accessible)',
    'Pierre Light Soft (Softer light theme)',
    'Pierre Light (Standard light theme)',
    'Pierre Light Vibrant (Vibrant light accents)',
    'Pierre Light Protanopia/Deuteranopia (Red-green accessible)',
    'Pierre Light Tritanopia (Blue-yellow accessible)',
    // Shiki Dark Themes
    'GitHub Dark',
    'GitHub Dark Dimmed',
    'Catppuccin Mocha',
    'Catppuccin Macchiato',
    'Catppuccin Frappé',
    'Dracula',
    'Dracula Soft',
    'Tokyo Night',
    'Nord',
    'One Dark Pro',
    'Solarized Dark',
    'Monokai',
    'Ayu Dark',
    'Ayu Mirage',
    'Vesper',
    'Poimandres',
    'Rosé Pine',
    'Rosé Pine Moon',
    'Everforest Dark',
    'Gruvbox Dark',
    'Kanagawa Wave',
    'Night Owl',
    // Shiki Light Themes
    'GitHub Light',
    'GitHub Light Default',
    'Catppuccin Latte',
    'One Light',
    'Solarized Light',
    'Rosé Pine Dawn',
    'Everforest Light',
    'Gruvbox Light',
    'Vitesse Light',
    'Light+ (Default Light)',
];

export const WEB_ADDITIONAL_SETTINGS: readonly SettingDefinition[] = [
    {
        key: 'appearance.theme',
        title: 'Color Theme',
        description: 'Color theme for the standalone web application and diff viewer.',
        category: 'Appearance',
        type: 'string',
        default: 'pierre-dark-soft',
        enum: AVAILABLE_THEMES,
        enumDescriptions: THEME_DESCRIPTIONS,
    },
    {
        key: 'appearance.language',
        title: 'Display Language',
        description: 'Display language for the standalone web application.',
        category: 'Appearance',
        type: 'string',
        default: 'auto',
        enum: LOCALE_OPTIONS.map((opt) => opt.value),
        enumDescriptions: [
            'Auto (Browser Language)',
            'English',
            'Simplified Chinese',
            'Traditional Chinese',
            'Japanese',
            'Korean',
            'German',
            'Spanish',
            'French',
            'Portuguese (Brazil)',
        ],
    },
    {
        key: 'diff.style',
        title: 'Default Diff View Style',
        description: 'Default side-by-side or unified presentation when opening diffs.',
        category: 'Diff Viewer',
        type: 'string',
        default: 'split',
        enum: ['split', 'unified'],
        enumDescriptions: ['Side-by-side split presentation', 'Single-column unified presentation'],
    },
];

export const ALL_SETTINGS: readonly SettingDefinition[] = [...WEB_ADDITIONAL_SETTINGS, ...PACKAGE_SETTINGS];

export function getCategories(settings: readonly SettingDefinition[] = ALL_SETTINGS): string[] {
    const categories = new Set<string>();
    for (const s of settings) {
        categories.add(s.category);
    }
    // Return with Appearance first, then General, then others sorted alphabetically
    const order = ['Appearance', 'General', 'Diff Viewer', 'Commit Editor', 'Log Graph', 'Repositories', 'Performance'];
    const result: string[] = [];
    for (const cat of order) {
        if (categories.has(cat)) {
            result.push(cat);
            categories.delete(cat);
        }
    }
    const remaining = Array.from(categories).sort();
    return [...result, ...remaining];
}

export function getLocalizedSettingCategory(category: string): string {
    switch (category) {
        case 'All':
            return t('All');
        case 'Appearance':
            return t('Appearance');
        case 'General':
            return t('General');
        case 'Diff Viewer':
            return t('Diff Viewer');
        case 'Commit Editor':
            return t('Commit Editor');
        case 'Log Graph':
            return t('Log Graph');
        case 'Repositories':
            return t('Repositories');
        case 'Performance':
            return t('Performance');
        default:
            return category;
    }
}

export function getLocalizedSettingTitle(setting: SettingDefinition): string {
    switch (setting.key) {
        case 'appearance.theme':
            return t('Color Theme');
        case 'appearance.language':
            return t('Display Language');
        case 'diff.style':
            return t('Default Diff View Style');
        case 'refreshDebounceMillis':
            return t('Refresh Debounce Millis');
        case 'readTimeoutSeconds':
            return t('Read Timeout Seconds');
        case 'mutationTimeoutSeconds':
            return t('Mutation Timeout Seconds');
        case 'showProcessMonitorPanel':
            return t('Show Process Monitor Panel');
        case 'refreshDebounceMaxMultiplier':
            return t('Refresh Debounce Max Multiplier');
        case 'fileWatcherMode':
            return t('File Watcher Mode');
        case 'codeForge.provider':
            return t('Code Forge Provider');
        case 'codeForge.adapterCommand':
            return t('Code Forge Adapter Command');
        case 'codeForge.enableComments':
            return t('Code Forge Enable Comments');
        case 'codeForge.pollIntervalSeconds':
            return t('Code Forge Poll Interval Seconds');
        case 'codeForge.minRefreshIntervalSeconds':
            return t('Code Forge Min Refresh Interval Seconds');
        case 'gerrit.host':
            return t('Gerrit Host');
        case 'gerrit.project':
            return t('Gerrit Project');
        case 'gitlab.host':
            return t('Gitlab Host');
        case 'github.host':
            return t('GitHub Host');
        case 'alwaysUploadStack':
            return t('Always Upload Stack');
        case 'uploadCommand':
            return t('Upload Command');
        case 'syncCommand':
            return t('Sync Command');
        case 'minChangeIdLength':
            return t('Min Change Id Length');
        case 'maxMutableAncestors':
            return t('Max Mutable Ancestors');
        case 'scm.ancestorsRevset':
            return t('SCM Ancestors Revset');
        case 'logTheme':
            return t('Log Theme');
        case 'graphLabelAlignment':
            return t('Graph Label Alignment');
        case 'commit.titleWidthRuler':
            return t('Commit Title Width Ruler');
        case 'commit.bodyWidthRuler':
            return t('Commit Body Width Ruler');
        case 'commit.formatDescriptionOnSave':
            return t('Commit Format Description On Save');
        case 'suppressGitColocationWarning':
            return t('Suppress Git Colocation Warning');
        case 'binaryPath':
            return t('Binary Path');
        case 'operationUsername':
            return t('Operation Username');
        case 'workspacesLocation':
            return t('Workspaces Location');
        case 'openDiffOnClick':
            return t('Open Diff On Click');
        case 'openCommitDiffBeside':
            return t('Open Commit Diff Beside');
        case 'editableMutableDiffs':
            return t('Editable Mutable Diffs');
        case 'autoRepositoryDetection':
            return t('Auto Repository Detection');
        case 'scanRepositories':
            return t('Scan Repositories');
        case 'ignoredRepositories':
            return t('Ignored Repositories');
        default:
            return setting.title;
    }
}

export function getLocalizedSettingDescription(setting: SettingDefinition): string {
    if (setting.descriptionKey) {
        return tNls(setting.descriptionKey, setting.description);
    }
    switch (setting.key) {
        case 'appearance.theme':
            return t('Color theme for the standalone web application and diff viewer.');
        case 'appearance.language':
            return t('Display language for the standalone web application.');
        case 'diff.style':
            return t('Default side-by-side or unified presentation when opening diffs.');
        default:
            return setting.description;
    }
}

export function getLocalizedEnumDescription(setting: SettingDefinition, index: number): string | undefined {
    const fallback = setting.enumDescriptions?.[index];
    const nlsKey = setting.enumDescriptionKeys?.[index];
    if (nlsKey) {
        return tNls(nlsKey, fallback ?? '');
    }
    const enumValue = setting.enum?.[index];
    if (setting.key === 'appearance.language') {
        const matchedOption = LOCALE_OPTIONS.find((opt) => opt.value === enumValue);
        return matchedOption ? getLocalizedLanguagePreferenceLabel(matchedOption.value) : fallback;
    }
    if (setting.key === 'diff.style') {
        if (enumValue === 'split') {
            return t('Side-by-side split presentation');
        }
        if (enumValue === 'unified') {
            return t('Single-column unified presentation');
        }
        return fallback;
    }
    return fallback;
}

export function filterSettings(
    settings: readonly SettingDefinition[],
    searchQuery: string,
    categoryFilter?: string,
): SettingDefinition[] {
    const query = searchQuery.trim().toLowerCase();
    return settings.filter((s) => {
        if (categoryFilter && categoryFilter !== 'All' && s.category !== categoryFilter) {
            return false;
        }
        if (!query) {
            return true;
        }
        return (
            s.key.toLowerCase().includes(query) ||
            s.title.toLowerCase().includes(query) ||
            s.description.toLowerCase().includes(query) ||
            getLocalizedSettingTitle(s).toLowerCase().includes(query) ||
            getLocalizedSettingDescription(s).toLowerCase().includes(query)
        );
    });
}
