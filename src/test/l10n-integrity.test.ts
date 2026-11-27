/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../..');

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

describe('l10n manifest and bundle integrity', () => {
    it('ensures every %key% in package.json exists in package.nls.json and package.nls.zh-cn.json with no unused keys', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as Record<
            string,
            unknown
        >;
        expect(pkg.l10n).toBe('./l10n');

        const manifestRefs = new Set<string>();
        collectManifestNlsRefs(pkg, manifestRefs);
        expect(manifestRefs.size).toBeGreaterThan(100);

        const enNls = readJsonRecord('package.nls.json');
        const zhNls = readJsonRecord('package.nls.zh-cn.json');

        for (const ref of manifestRefs) {
            expect(enNls[ref]?.trim().length, `Missing or empty "${ref}" in package.nls.json`).toBeGreaterThan(0);
            expect(zhNls[ref]?.trim().length, `Missing or empty "${ref}" in package.nls.zh-cn.json`).toBeGreaterThan(0);
        }

        for (const key of Object.keys(enNls)) {
            expect(manifestRefs.has(key), `Unused key "${key}" in package.nls.json`).toBe(true);
        }
        for (const key of Object.keys(zhNls)) {
            expect(Object.hasOwn(enNls, key), `Extra key "${key}" in package.nls.zh-cn.json`).toBe(true);
        }
    });

    it('ensures l10n/bundle.l10n.json and l10n/bundle.l10n.zh-cn.json have matching keys and placeholders', () => {
        const enBundle = readJsonRecord('l10n/bundle.l10n.json');
        const zhBundle = readJsonRecord('l10n/bundle.l10n.zh-cn.json');

        const enKeys = Object.keys(enBundle);
        const zhKeys = Object.keys(zhBundle);

        for (const key of enKeys) {
            expect(
                Object.hasOwn(zhBundle, key),
                `Missing translation for "${key}" in l10n/bundle.l10n.zh-cn.json`,
            ).toBe(true);
            expect(zhBundle[key].trim().length, `Empty translation for "${key}"`).toBeGreaterThan(0);

            const expectedPlaceholders = collectPlaceholderIndices(enBundle[key]);
            const actualPlaceholders = collectPlaceholderIndices(zhBundle[key]);
            expect(actualPlaceholders, `Placeholder mismatch for "${key}"`).toEqual(expectedPlaceholders);
        }

        for (const key of zhKeys) {
            expect(Object.hasOwn(enBundle, key), `Extra key "${key}" in l10n/bundle.l10n.zh-cn.json`).toBe(true);
        }
    });
});
