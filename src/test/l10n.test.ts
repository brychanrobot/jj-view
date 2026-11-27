/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import {
    configureL10n,
    formatMessage,
    getL10nSnapshot,
    getLocale,
    normalizeLocale,
    onDidChangeLocale,
    resetL10n,
    resolveSupportedLocale,
    setDefaultNlsBundle,
    t,
    tNls,
    tWithComment,
} from '../core/l10n';
import { Uri } from '../core/uri-utils';
import { initWebviewL10n } from '../core/webview/common/l10n-init';
import { REBASE_BRANCH_MODIFIER } from '../core/webview/log/utils/drag-modifiers';
import { getWebviewHtml, safeJsonStringify } from '../vscode/vscode-webview-html';
import { createMock } from './test-utils';

describe('core l10n runtime', () => {
    afterEach(() => {
        resetL10n();
    });

    it('formats positional placeholders in a single pass without double interpolation', () => {
        expect(formatMessage('Hello {0}, welcome to {1}', ['Alice', 'JJ View'])).toBe(
            'Hello Alice, welcome to JJ View',
        );
        expect(formatMessage('{1} -> {0}', ['first', 'second'])).toBe('second -> first');
        expect(formatMessage('Value: {0}, Extra: {1}', ['{1}', 'ok'])).toBe('Value: {1}, Extra: ok');
        expect(formatMessage('Unmatched {5}', ['onlyOne'])).toBe('Unmatched {5}');
    });

    it('normalizes BCP-47 and VS Code locale tags consistently', () => {
        expect(normalizeLocale('en-US')).toBe('en-us');
        expect(normalizeLocale('zh')).toBe('zh-cn');
        expect(normalizeLocale('zh_CN')).toBe('zh-cn');
        expect(normalizeLocale('zh-Hans')).toBe('zh-cn');
        expect(normalizeLocale('zh-Hans-CN')).toBe('zh-cn');
        expect(normalizeLocale('zh-SG')).toBe('zh-cn');
        expect(normalizeLocale('zh-CN-u-ca-gregory')).toBe('zh-cn');
        expect(normalizeLocale('zh_TW')).toBe('zh-tw');
        expect(normalizeLocale('zh-Hant-HK')).toBe('zh-tw');
        expect(normalizeLocale('zh-TW-u-ca-chinese')).toBe('zh-tw');
    });

    it('resolves supported locales using exact match, right-to-left subtag walk, base-to-region fallback, and default en', () => {
        const supported = ['en', 'zh-cn', 'zh-tw', 'ja', 'ko', 'de', 'es', 'fr', 'pt-br'] as const;
        expect(resolveSupportedLocale(['zh-Hans'], supported)).toBe('zh-cn');
        expect(resolveSupportedLocale(['zh-TW-u-ca-chinese'], supported)).toBe('zh-tw');
        expect(resolveSupportedLocale(['zh-HK'], supported)).toBe('zh-tw');
        expect(resolveSupportedLocale(['fr-FR', 'zh_CN'], supported)).toBe('fr');
        expect(resolveSupportedLocale(['it-IT', 'zh_CN'], supported)).toBe('zh-cn');
        expect(resolveSupportedLocale(['ja-JP'], supported)).toBe('ja');
        expect(resolveSupportedLocale(['ko-KR'], supported)).toBe('ko');
        expect(resolveSupportedLocale(['de-AT'], supported)).toBe('de');
        expect(resolveSupportedLocale(['es-MX'], supported)).toBe('es');
        expect(resolveSupportedLocale(['pt'], supported)).toBe('pt-br');
        expect(resolveSupportedLocale(['pt-PT'], supported)).toBe('pt-br');
        expect(resolveSupportedLocale(['en-GB'], supported)).toBe('en');
        expect(resolveSupportedLocale(['it-IT'], supported)).toBe('en');
    });

    it('translates messages via bundle, comment key, NLS bundle, and custom translators', () => {
        setDefaultNlsBundle({ 'command.new.title': 'New' });
        configureL10n({
            locale: 'zh_CN',
            bundle: {
                'Commit {0}': '提交 {0}',
                'Open/button': '打开（按钮）',
            },
            nlsBundle: {
                'command.commit.title': '提交',
            },
        });

        expect(getLocale()).toBe('zh-cn');
        expect(t('Commit {0}', 'abc')).toBe('提交 abc');
        expect(t('Untranslated {0}', 42)).toBe('Untranslated 42');
        expect(tWithComment('Open', 'button')).toBe('打开（按钮）');
        expect(tWithComment('Commit {0}', 'action', 'xyz')).toBe('提交 xyz');
        expect(tNls('command.commit.title')).toBe('提交');
        expect(tNls('command.new.title')).toBe('New');
        expect(tNls('missing.key', 'Fallback')).toBe('Fallback');
    });

    it('delegates to custom translator callbacks when configured', () => {
        const translator = vi.fn(
            (msg: string, args: readonly (string | number | boolean)[]) => `[T] ${msg} (${args.join(',')})`,
        );
        const translatorWithComment = vi.fn(
            (msg: string, comment: string, args: readonly (string | number | boolean)[]) =>
                `[TC:${comment}] ${msg} (${args.join(',')})`,
        );

        configureL10n({
            locale: 'zh-cn',
            translator,
            translatorWithComment,
        });

        expect(t('Hello {0}', 'world')).toBe('[T] Hello {0} (world)');
        expect(tWithComment('Edit', 'verb', 1)).toBe('[TC:verb] Edit (1)');
        expect(translator).toHaveBeenCalledTimes(1);
        expect(translatorWithComment).toHaveBeenCalledTimes(1);

        configureL10n({ locale: 'zh-cn', translator });
        expect(tWithComment('Open', 'button', 2)).toBe('[T] Open (2)');
        expect(translator).toHaveBeenCalledTimes(2);
    });

    it('notifies listeners on configureL10n and resetL10n', () => {
        const events: string[] = [];
        const disposable = onDidChangeLocale((locale) => {
            events.push(locale);
        });
        try {
            configureL10n({ locale: 'zh-Hans', bundle: { a: 'b' } });
            expect(getL10nSnapshot()).toEqual({ locale: 'zh-cn', bundle: { a: 'b' } });
            resetL10n();
            expect(events).toEqual(['zh-cn', 'en']);
            expect(getL10nSnapshot()).toEqual({ locale: 'en', bundle: {} });
        } finally {
            disposable.dispose();
        }
    });
});

describe('getWebviewHtml l10n injection', () => {
    afterEach(() => {
        resetL10n();
    });

    const mockWebview = createMock<vscode.Webview>({
        cspSource: 'vscode-webview://test',
        asWebviewUri: (uri: vscode.Uri) => uri,
    });

    it('sets html lang and omits __JJ_VIEW_L10N__ when bundle is empty', () => {
        const html = getWebviewHtml({
            webview: mockWebview,
            extensionUri: Uri.file('/tmp/ext'),
            scriptPath: ['dist', 'webview', 'index.js'],
            title: 'JJ Log',
        });

        expect(html).toContain('<html lang="en">');
        expect(html).not.toContain('id="__JJ_VIEW_L10N__"');
    });

    it('injects active locale and escaped __JJ_VIEW_L10N__ bundle script', () => {
        configureL10n({
            locale: 'zh-cn',
            bundle: {
                'JJ Log': 'JJ 日志',
                'Check </script>': '检查 </script>',
            },
        });

        const html = getWebviewHtml({
            webview: mockWebview,
            extensionUri: Uri.file('/tmp/ext'),
            scriptPath: ['dist', 'webview', 'index.js'],
            title: 'JJ 日志',
        });

        expect(html).toContain('<html lang="zh-cn">');
        expect(html).toContain('id="__JJ_VIEW_L10N__"');
        expect(html).toContain('"JJ Log":"JJ 日志"');
        expect(html).not.toContain('检查 </script>');
    });

    it('normalizes options.locale and escapes attributes and undefined JSON safely', () => {
        expect(safeJsonStringify(undefined)).toBe('null');

        const html = getWebviewHtml({
            webview: mockWebview,
            extensionUri: Uri.file('/tmp/ext'),
            scriptPath: ['dist', 'webview', 'index.js'],
            title: 'Title </title><script>"x"',
            locale: 'zh_CN',
            l10nBundle: { Hello: '你好' },
        });

        expect(html).toContain('<html lang="zh-cn">');
        expect(html).toContain('<title>Title &lt;/title&gt;&lt;script&gt;&quot;x&quot;</title>');
        expect(html).toContain('"Hello":"你好"');
    });
});

describe('initWebviewL10n', () => {
    const originalDocument = globalThis.document;

    afterEach(() => {
        Object.defineProperty(globalThis, 'document', {
            value: originalDocument,
            configurable: true,
            writable: true,
        });
        resetL10n();
    });

    it('hydrates locale and valid string-record bundle from DOM and rejects malformed payloads', () => {
        const setMockDoc = (lang: string, textContent: string | null) => {
            Object.defineProperty(globalThis, 'document', {
                value: {
                    documentElement: { lang },
                    getElementById: (id: string) =>
                        id === '__JJ_VIEW_L10N__' && textContent !== null ? { textContent } : null,
                },
                configurable: true,
                writable: true,
            });
        };

        setMockDoc('zh-cn', '{"Commit":"提交"}');
        initWebviewL10n();
        expect(getLocale()).toBe('zh-cn');
        expect(t('Commit')).toBe('提交');

        setMockDoc('en', '{"bad": 123}');
        initWebviewL10n();
        expect(getLocale()).toBe('en');
        expect(t('Commit')).toBe('Commit');

        setMockDoc('en', '{not-valid-json');
        initWebviewL10n();
        expect(getLocale()).toBe('en');
        expect(t('Commit')).toBe('Commit');
    });
});

describe('drag-modifiers reactive l10n getters', () => {
    afterEach(() => {
        resetL10n();
    });

    it('evaluates localized modifier strings lazily when configureL10n changes locale', () => {
        expect(REBASE_BRANCH_MODIFIER.label).toBe('Rebase Branch');
        expect(REBASE_BRANCH_MODIFIER.badgeText).toBe('Rebase branch here');

        configureL10n({
            locale: 'zh-cn',
            bundle: {
                'Rebase Branch': '变基分支',
                'Rebase branch here': '变基分支至此',
            },
        });

        expect(REBASE_BRANCH_MODIFIER.label).toBe('变基分支');
        expect(REBASE_BRANCH_MODIFIER.badgeText).toBe('变基分支至此');
    });
});
