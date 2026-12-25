/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import AdmZip from 'adm-zip';

const vsixPath = process.argv[2];
if (!vsixPath) {
    console.error('Usage: node tooling/verify-vsix.ts <vsix-path>');
    process.exit(1);
}

if (!fs.existsSync(vsixPath)) {
    console.error(`Error: File not found: ${vsixPath}`);
    process.exit(1);
}

const zip = new AdmZip(vsixPath);
const entries = zip.getEntries().map((e: AdmZip.IZipEntry) => e.entryName);

const TRANSLATED_LOCALES = ['zh-cn', 'zh-tw', 'ja', 'ko', 'de', 'es', 'fr', 'pt-br'] as const;

// Essential platform-specific native binaries to check for a universal build.
// (Filenames in VSIX are prefixed with 'extension/')
const requiredEntries = [
    'extension/dist/node_modules/@parcel/watcher-linux-x64-glibc/watcher.node',
    'extension/dist/node_modules/@parcel/watcher-win32-x64/watcher.node',
    'extension/dist/node_modules/@parcel/watcher-darwin-arm64/watcher.node',
    // Bundled Go helper binaries (all supported OS/arch targets for the universal VSIX)
    'extension/dist/helper/jj-view-helper-linux-amd64',
    'extension/dist/helper/jj-view-helper-linux-arm64',
    'extension/dist/helper/jj-view-helper-darwin-amd64',
    'extension/dist/helper/jj-view-helper-darwin-arm64',
    'extension/dist/helper/jj-view-helper-windows-amd64.exe',
    'extension/dist/helper/jj-view-helper-windows-arm64.exe',
    // Localization manifests and bundles
    'extension/package.nls.json',
    'extension/l10n/bundle.l10n.json',
    ...TRANSLATED_LOCALES.flatMap((locale) => [
        `extension/package.nls.${locale}.json`,
        `extension/l10n/bundle.l10n.${locale}.json`,
    ]),
];

let missing = 0;
for (const entry of requiredEntries) {
    if (!entries.includes(entry)) {
        console.error(`Missing required entry: ${entry}`);
        missing++;
    } else {
        console.log(`Verified: ${entry}`);
    }
}

const staleScripts = entries.filter((entry: string) => entry.startsWith('extension/scripts/'));
for (const entry of staleScripts) {
    console.error(`Unexpected legacy script entry: ${entry}`);
}

if (missing > 0 || staleScripts.length > 0) {
    console.error(
        `\nFAILED: Found ${missing} missing essential packaged files and ${staleScripts.length} stale script entries.`,
    );
    process.exit(1);
}

console.log('\nVSIX verification successful.');
process.exit(0);
