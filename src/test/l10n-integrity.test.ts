/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseSvelte } from 'svelte/compiler';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SOURCE_SCAN_DIRS = ['src/core', 'src/vscode', 'src/utils', 'web/src'];
const TRANSLATED_LOCALES = ['zh-cn', 'zh-tw', 'ja', 'ko', 'de', 'es', 'fr', 'pt-br'] as const;

function readJsonRecord(relativePath: string): Record<string, string> {
    const fullPath = path.join(REPO_ROOT, relativePath);
    return JSON.parse(fs.readFileSync(fullPath, 'utf8')) as Record<string, string>;
}

function collectPlaceholderIndices(text: string): string[] {
    const matches = new Set<string>();
    for (const m of text.matchAll(/\{(\d+)\}/g)) {
        matches.add(m[1]);
    }
    return Array.from(matches).sort();
}

function collectManifestNlsRefs(node: unknown, refs: Set<string>): void {
    if (typeof node === 'string') {
        const match = node.match(/^%([^%]+)%$/);
        if (match) {
            refs.add(match[1]);
        }
        return;
    }
    if (Array.isArray(node)) {
        for (const item of node) {
            collectManifestNlsRefs(item, refs);
        }
        return;
    }
    if (node && typeof node === 'object') {
        for (const value of Object.values(node)) {
            collectManifestNlsRefs(value, refs);
        }
    }
}

function walkSourceFiles(dir: string, out: string[]): void {
    if (!fs.existsSync(dir)) {
        return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walkSourceFiles(fullPath, out);
            continue;
        }
        if (
            (entry.name.endsWith('.ts') || entry.name.endsWith('.svelte')) &&
            !entry.name.endsWith('.d.ts') &&
            !entry.name.endsWith('.test.ts') &&
            !entry.name.endsWith('.spec.ts')
        ) {
            out.push(fullPath);
        }
    }
}

function extractKeysFromTypeScript(sourceText: string, filePath: string, keys: Set<string>): void {
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
            const callee = node.expression.text;
            const [firstArg, secondArg] = node.arguments;
            if ((callee === 't' || callee === 'localize') && firstArg && ts.isStringLiteralLike(firstArg)) {
                keys.add(firstArg.text);
            } else if (
                callee === 'tWithComment' &&
                firstArg &&
                secondArg &&
                ts.isStringLiteralLike(firstArg) &&
                ts.isStringLiteralLike(secondArg)
            ) {
                keys.add(`${firstArg.text}/${secondArg.text}`);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function getStringLiteralValue(node: unknown): string | undefined {
    if (!isRecord(node)) {
        return undefined;
    }
    if (node.type === 'Literal' && typeof node.value === 'string') {
        return node.value;
    }
    if (
        node.type === 'TemplateLiteral' &&
        Array.isArray(node.expressions) &&
        node.expressions.length === 0 &&
        Array.isArray(node.quasis) &&
        node.quasis.length === 1 &&
        isRecord(node.quasis[0]) &&
        isRecord(node.quasis[0].value) &&
        typeof node.quasis[0].value.cooked === 'string'
    ) {
        return node.quasis[0].value.cooked;
    }
    return undefined;
}

function extractKeysFromSvelteAst(node: unknown, keys: Set<string>): void {
    if (Array.isArray(node)) {
        for (const item of node) {
            extractKeysFromSvelteAst(item, keys);
        }
        return;
    }
    if (!isRecord(node)) {
        return;
    }

    if (node.type === 'CallExpression' && isRecord(node.callee) && node.callee.type === 'Identifier') {
        const calleeName = node.callee.name;
        const args = Array.isArray(node.arguments) ? node.arguments : [];
        const firstVal = getStringLiteralValue(args[0]);
        const secondVal = getStringLiteralValue(args[1]);
        if ((calleeName === 't' || calleeName === 'localize') && firstVal !== undefined) {
            keys.add(firstVal);
        } else if (calleeName === 'tWithComment' && firstVal !== undefined && secondVal !== undefined) {
            keys.add(`${firstVal}/${secondVal}`);
        }
    }

    for (const child of Object.values(node)) {
        if (child && typeof child === 'object') {
            extractKeysFromSvelteAst(child, keys);
        }
    }
}

function collectUsedRuntimeKeys(): Set<string> {
    const files: string[] = [];
    for (const relDir of SOURCE_SCAN_DIRS) {
        walkSourceFiles(path.join(REPO_ROOT, relDir), files);
    }

    const keys = new Set<string>();
    for (const filePath of files) {
        const content = fs.readFileSync(filePath, 'utf8');
        if (filePath.endsWith('.ts')) {
            extractKeysFromTypeScript(content, filePath, keys);
            continue;
        }

        const ast = parseSvelte(content, { filename: filePath, modern: true });
        extractKeysFromSvelteAst([ast.module, ast.instance, ast.fragment], keys);
    }
    return keys;
}

describe('l10n manifest and bundle integrity', () => {
    it('ensures every %key% in package.json exists in package.nls.json and all translated package.nls.<locale>.json with no unused keys', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as Record<
            string,
            unknown
        >;
        expect(pkg.l10n).toBe('./l10n');

        const manifestRefs = new Set<string>();
        collectManifestNlsRefs(pkg, manifestRefs);
        expect(manifestRefs.size).toBeGreaterThan(100);

        const enNls = readJsonRecord('package.nls.json');
        for (const ref of manifestRefs) {
            expect(enNls[ref]?.trim().length, `Missing or empty "${ref}" in package.nls.json`).toBeGreaterThan(0);
        }
        for (const key of Object.keys(enNls)) {
            expect(manifestRefs.has(key), `Unused key "${key}" in package.nls.json`).toBe(true);
        }

        for (const locale of TRANSLATED_LOCALES) {
            const nlsPath = `package.nls.${locale}.json`;
            const localizedNls = readJsonRecord(nlsPath);
            for (const ref of manifestRefs) {
                expect(localizedNls[ref]?.trim().length, `Missing or empty "${ref}" in ${nlsPath}`).toBeGreaterThan(0);
            }
            for (const key of Object.keys(localizedNls)) {
                expect(Object.hasOwn(enNls, key), `Extra key "${key}" in ${nlsPath}`).toBe(true);
            }
        }
    });

    it('ensures l10n/bundle.l10n.json and all l10n/bundle.l10n.<locale>.json have matching keys, placeholders, and cover all source calls', () => {
        const enBundle = readJsonRecord('l10n/bundle.l10n.json');

        const usedKeys = Array.from(collectUsedRuntimeKeys()).sort();
        expect(usedKeys.length).toBeGreaterThan(200);

        const missingEn = usedKeys.filter((key) => !Object.hasOwn(enBundle, key));
        expect(missingEn, 'Keys missing from l10n/bundle.l10n.json').toEqual([]);

        const usedKeySet = new Set(usedKeys);
        const enKeys = Object.keys(enBundle);
        const unusedEn = enKeys.filter((key) => !usedKeySet.has(key));
        expect(unusedEn, 'Unused keys in l10n/bundle.l10n.json').toEqual([]);

        for (const locale of TRANSLATED_LOCALES) {
            const bundlePath = `l10n/bundle.l10n.${locale}.json`;
            const localizedBundle = readJsonRecord(bundlePath);

            const missingUsed = usedKeys.filter((key) => !Object.hasOwn(localizedBundle, key));
            expect(missingUsed, `Keys missing from ${bundlePath}`).toEqual([]);

            for (const key of enKeys) {
                expect(Object.hasOwn(localizedBundle, key), `Missing translation for "${key}" in ${bundlePath}`).toBe(
                    true,
                );
                expect(
                    localizedBundle[key].trim().length,
                    `Empty translation for "${key}" in ${bundlePath}`,
                ).toBeGreaterThan(0);

                const expectedPlaceholders = collectPlaceholderIndices(enBundle[key]);
                const actualPlaceholders = collectPlaceholderIndices(localizedBundle[key]);
                expect(actualPlaceholders, `Placeholder mismatch for "${key}" in ${bundlePath}`).toEqual(
                    expectedPlaceholders,
                );
            }

            for (const key of Object.keys(localizedBundle)) {
                expect(Object.hasOwn(enBundle, key), `Extra key "${key}" in ${bundlePath}`).toBe(true);
            }
        }
    });

    it('prevents unwrapped user-facing English literals in notification calls and Svelte accessibility/tooltip attributes', () => {
        const notificationMethods = new Set([
            'showInformation',
            'showInformationMessage',
            'showWarning',
            'showWarningMessage',
            'showErrorMessage',
            'showModalWarning',
            'withProgress',
        ]);
        const auditedAttrs = new Set(['aria-label', 'placeholder', 'title']);
        const violations: string[] = [];

        const scanTsText = (filePath: string, sourceText: string): void => {
            const relPath = path.relative(REPO_ROOT, filePath);
            const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
            const visit = (node: ts.Node): void => {
                if (ts.isCallExpression(node)) {
                    let methodName: string | undefined;
                    if (ts.isIdentifier(node.expression)) {
                        methodName = node.expression.text;
                    } else if (ts.isPropertyAccessExpression(node.expression)) {
                        methodName = node.expression.name.text;
                    }
                    const firstArg = node.arguments[0];
                    if (
                        methodName &&
                        notificationMethods.has(methodName) &&
                        firstArg &&
                        (ts.isStringLiteralLike(firstArg) || ts.isTemplateExpression(firstArg))
                    ) {
                        const { line } = sourceFile.getLineAndCharacterOfPosition(firstArg.getStart(sourceFile));
                        violations.push(`${relPath}:${line + 1} raw literal passed to ${methodName}(...)`);
                    }
                }
                ts.forEachChild(node, visit);
            };
            visit(sourceFile);
        };

        const scanSvelteAttrs = (filePath: string, node: unknown): void => {
            if (Array.isArray(node)) {
                for (const item of node) {
                    scanSvelteAttrs(filePath, item);
                }
                return;
            }
            if (!isRecord(node)) {
                return;
            }
            if (node.type === 'Attribute' && typeof node.name === 'string' && auditedAttrs.has(node.name)) {
                if (Array.isArray(node.value) && node.value.length > 0) {
                    const allStaticText = node.value.every((chunk) => isRecord(chunk) && chunk.type === 'Text');
                    if (allStaticText) {
                        const combined = node.value
                            .map((chunk) => (isRecord(chunk) && typeof chunk.data === 'string' ? chunk.data : ''))
                            .join('');
                        if (/[A-Za-z]{2,}/.test(combined)) {
                            const relPath = path.relative(REPO_ROOT, filePath);
                            violations.push(`${relPath} static ${node.name}="${combined}"`);
                        }
                    }
                }
            }
            for (const child of Object.values(node)) {
                if (child && typeof child === 'object') {
                    scanSvelteAttrs(filePath, child);
                }
            }
        };

        const files: string[] = [];
        for (const relDir of SOURCE_SCAN_DIRS) {
            walkSourceFiles(path.join(REPO_ROOT, relDir), files);
        }

        for (const filePath of files) {
            const content = fs.readFileSync(filePath, 'utf8');
            if (filePath.endsWith('.ts')) {
                scanTsText(filePath, content);
                continue;
            }
            const ast = parseSvelte(content, { filename: filePath, modern: true });
            scanSvelteAttrs(filePath, ast.fragment);
        }

        expect(violations, 'Unwrapped UI strings found').toEqual([]);
    });
});
