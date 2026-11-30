/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import PierreMultiDiffViewer from '../src/diff/PierreMultiDiffViewer.svelte';

describe('PierreMultiDiffViewer Component', () => {
    it('renders multi-diff viewer with floating toggle for single file', () => {
        const result = render(PierreMultiDiffViewer, {
            props: {
                title: 'Review Single Change',
                files: [
                    {
                        filename: 'src/file1.ts',
                        originalContent: 'const a = 1;',
                        modifiedContent: 'const a = 2;',
                    },
                ],
            },
        });
        const html = result.body;

        expect(html).toContain('pierre-multi-diff-viewer');
        expect(html).not.toContain('multi-diff-toolbar');
        expect(html).toContain('toggle-split-diff');
        expect(html).toContain('toggle-unified-diff');
        expect(html).toContain('multi-diff-content-container');
    });

    it('renders multi-diff viewer with floating toggle for multiple files', () => {
        const result = render(PierreMultiDiffViewer, {
            props: {
                title: 'Working Copy Changes',
                files: [
                    {
                        filename: 'feature-a.txt',
                        originalContent: 'original a',
                        modifiedContent: 'modified a',
                    },
                    {
                        filename: 'feature-b.txt',
                        originalContent: 'original b',
                        modifiedContent: 'modified b',
                    },
                    {
                        filename: 'feature-c.txt',
                        originalContent: '',
                        modifiedContent: 'new c',
                        fileStatus: 'added',
                    },
                ],
            },
        });
        const html = result.body;

        expect(html).toContain('pierre-multi-diff-viewer');
        expect(html).not.toContain('multi-diff-toolbar');
        expect(html).toContain('toggle-split-diff');
        expect(html).toContain('toggle-unified-diff');
        expect(html).toContain('multi-diff-content-container');
    });

    it('renders empty multi-diff viewer gracefully when files array is empty', () => {
        const result = render(PierreMultiDiffViewer, {
            props: {
                title: 'Empty Changes',
                files: [],
            },
        });
        const html = result.body;

        expect(html).toContain('pierre-multi-diff-viewer');
        expect(html).not.toContain('multi-diff-toolbar');
    });

    it('renders multi-diff viewer when filenames have leading slashes', () => {
        const result = render(PierreMultiDiffViewer, {
            props: {
                title: 'Changes with leading slash paths',
                files: [
                    {
                        filename: '/src/targeting.ts',
                        originalContent: 'old',
                        modifiedContent: 'new',
                    },
                    {
                        filename: '\\config\\settings.json',
                        originalContent: '{}',
                        modifiedContent: '{"a": 1}',
                    },
                ],
            },
        });
        const html = result.body;

        expect(html).toContain('pierre-multi-diff-viewer');
        expect(html).toContain('multi-diff-content-container');
    });

    it('renders modified and genuine renamed entries including pure renames without failing', () => {
        const result = render(PierreMultiDiffViewer, {
            props: {
                title: 'Mixed Modified and Renamed',
                files: [
                    {
                        filename: 'cli/src/cli_util.rs',
                        fileStatus: 'modified',
                        originalContent: 'fn util() { 1 }\n',
                        modifiedContent: 'fn util() { 2 }\n',
                    },
                    {
                        filename: 'new_name.txt',
                        oldFilename: 'old_name.txt',
                        fileStatus: 'renamed',
                        originalContent: 'same content\n',
                        modifiedContent: 'same content\n',
                    },
                ],
            },
        });
        const html = result.body;

        expect(html).toContain('pierre-multi-diff-viewer');
        expect(html).toContain('multi-diff-content-container');
    });

    it('uses multi-diff-content-container directly as the scroll root without an outer scroll wrapper', () => {
        const result = render(PierreMultiDiffViewer, {
            props: {
                title: 'Scroll Root Check',
                files: [
                    {
                        filename: 'src/a.ts',
                        originalContent: 'const a = 1;\n',
                        modifiedContent: 'const a = 2;\n',
                    },
                ],
            },
        });
        const html = result.body;

        expect(html).toContain('multi-diff-content-container');
        expect(html).not.toContain('multi-diff-scroll-area');
    });

    it('renders image-only multi-diff without split/unified toggle', () => {
        const result = render(PierreMultiDiffViewer, {
            props: {
                title: 'Image Only Changes',
                files: [
                    {
                        filename: 'assets/logo.png',
                        fileStatus: 'modified',
                        originalContent: 'data:image/png;base64,AAAA',
                        modifiedContent: 'data:image/png;base64,BBBB',
                    },
                ],
            },
        });
        const html = result.body;

        expect(html).toContain('pierre-multi-diff-viewer');
        expect(html).toContain('multi-diff-image-list');
        expect(html).toContain('multi-diff-image-card');
        expect(html).not.toContain('toggle-split-diff');
    });

    it('keeps CodeView container and toggle for mixed text and image multi-diff', () => {
        const result = render(PierreMultiDiffViewer, {
            props: {
                title: 'Mixed Text and Image',
                files: [
                    {
                        filename: 'src/app.ts',
                        originalContent: 'const x = 1;\n',
                        modifiedContent: 'const x = 2;\n',
                    },
                    {
                        filename: 'assets/logo.png',
                        fileStatus: 'modified',
                        originalContent: 'data:image/png;base64,AAAA',
                        modifiedContent: 'data:image/png;base64,BBBB',
                    },
                ],
            },
        });
        const html = result.body;

        expect(html).toContain('toggle-split-diff');
        expect(html).toContain('multi-diff-content-container');
        expect(html).not.toContain('multi-diff-image-list');
    });

    it('treats binary plus image files without text diffs as image-only mode', () => {
        const result = render(PierreMultiDiffViewer, {
            props: {
                title: 'Binary and Image',
                files: [
                    {
                        filename: 'archive.zip',
                        fileStatus: 'modified',
                        originalContent: 'PK\u0003\u0004\u0000',
                        modifiedContent: 'PK\u0003\u0004\u0000',
                    },
                    {
                        filename: 'assets/icon.png',
                        fileStatus: 'added',
                        originalContent: '',
                        modifiedContent: 'data:image/png;base64,BBBB',
                    },
                ],
            },
        });
        const html = result.body;

        expect(html).toContain('multi-diff-image-list');
        expect(html).not.toContain('toggle-split-diff');
    });
});
