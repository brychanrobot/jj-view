// @vitest-environment happy-dom
/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import esbuild from 'esbuild';
import sveltePlugin from 'esbuild-svelte';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JjLogEntry } from '../../src/core/jj-types';
import type { ScmSnapshot } from '../../src/core/scm-model';

interface ScmPaneClientModule {
    mountScmPane: (
        target: Element,
        options: {
            snapshot: ScmSnapshot;
            workspaceRoot: string;
            repositories?: Array<{ workspaceRoot: string; snapshot: ScmSnapshot }>;
        },
    ) => () => void;
}

let clientMod: ScmPaneClientModule;
let buildTmpDir = '';

beforeAll(async () => {
    buildTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-view-scm-pane-keying-'));
    const clientOut = path.join(buildTmpDir, 'client.cjs');
    const repoRoot = path.resolve(__dirname, '../..');
    const componentPath = path.resolve(__dirname, '../src/scm/ScmPane.svelte');
    const contextKeyServicePath = path.resolve(__dirname, '../src/menu/context-key-service.ts');
    const menuRegistryPath = path.resolve(__dirname, '../src/menu/menu-registry.ts');
    const scmModelTypesPath = path.resolve(__dirname, '../../src/core/scm-model.ts');

    await esbuild.build({
        absWorkingDir: repoRoot,
        stdin: {
            contents: `import { flushSync, mount, unmount } from 'svelte';
import type { ScmSnapshot } from ${JSON.stringify(scmModelTypesPath)};
import { ContextKeyService } from ${JSON.stringify(contextKeyServicePath)};
import { MenuRegistry } from ${JSON.stringify(menuRegistryPath)};
import ScmPane from ${JSON.stringify(componentPath)};

export function mountScmPane(
    target: Element,
    options: {
        snapshot: ScmSnapshot;
        workspaceRoot: string;
        repositories?: Array<{ workspaceRoot: string; snapshot: ScmSnapshot }>;
    },
): () => void {
    const instance = mount(ScmPane, {
        target,
        props: {
            snapshot: options.snapshot,
            workspaceRoot: options.workspaceRoot,
            repositories: options.repositories,
            menuRegistry: new MenuRegistry(),
            rootContext: new ContextKeyService(),
            openDiffOnClick: true,
            onOpenResource: () => {},
            onCommit: () => {},
            onSetDescription: () => {},
            onAction: () => {},
        },
    });
    flushSync();
    return () => {
        void unmount(instance);
    };
}
`,
            resolveDir: repoRoot,
            loader: 'ts',
        },
        bundle: true,
        format: 'cjs',
        platform: 'browser',
        outfile: clientOut,
        logLevel: 'silent',
        plugins: [
            sveltePlugin({
                compilerOptions: {
                    dev: true,
                    css: 'external',
                },
            }),
        ],
    });

    const requireCjs = Module.createRequire(__filename);
    clientMod = requireCjs(clientOut) as ScmPaneClientModule;
});

afterAll(() => {
    if (buildTmpDir) {
        fs.rmSync(buildTmpDir, { recursive: true, force: true });
    }
});

function createMockLogEntry(overrides: Partial<JjLogEntry> = {}): JjLogEntry {
    return {
        change_id: 'qpvunstz1234',
        change_id_shortest: 'qpv',
        commit_id: 'abc123456789',
        description: 'feat: mock commit',
        author: { name: 'Test Author', email: 'test@example.com', timestamp: new Date().toISOString() },
        committer: { name: 'Test Committer', email: 'test@example.com', timestamp: new Date().toISOString() },
        parents: [],
        bookmarks: [],
        is_current_working_copy: false,
        is_immutable: false,
        is_empty: false,
        changes: [],
        ...overrides,
    };
}

function createDagSnapshot(): ScmSnapshot {
    return {
        currentEntry: createMockLogEntry({ is_current_working_copy: true }),
        workingCopyChanges: [{ path: 'wc.ts', status: 'modified' }],
        workingCopyStatuses: new Map([['wc.ts', { path: 'wc.ts', status: 'modified' }]]),
        workingCopyLabel: 'Working Copy',
        workingCopyContextValue: 'jj.group.workingCopy',
        conflictedPaths: [],
        ancestors: [
            {
                entry: createMockLogEntry({ commit_id: 'branch-a-commit', change_id: 'brancha11111' }),
                prefix: '@-2',
                isMutable: true,
                canSquash: true,
                canSquashIntoAncestor: false,
                changes: [{ path: 'a.ts', status: 'added' }],
                label: '@-2: branch A commit',
                contextValue: 'jj.group.allowShowMultiFileDiff jj.group.allowShowDetails jj.group.allowEdit',
            },
            {
                entry: createMockLogEntry({ commit_id: 'branch-b-commit', change_id: 'branchb22222' }),
                prefix: '@-2',
                isMutable: true,
                canSquash: false,
                canSquashIntoAncestor: false,
                changes: [{ path: 'b.ts', status: 'added' }],
                label: '@-2: branch B commit',
                contextValue: 'jj.group.allowShowMultiFileDiff jj.group.allowShowDetails jj.group.allowEdit',
            },
        ],
        parentMutable: false,
        canSquashIntoAncestor: true,
        hasChild: false,
        description: '',
        workingCopyCount: 1,
    };
}

describe('ScmPane client keyed rendering (#668)', () => {
    it('mounts DAG ancestors with duplicate prefixes without duplicate-key errors in single-repo and multi-repo modes', () => {
        const dagSnap = createDagSnapshot();
        const secondSnap: ScmSnapshot = {
            ...createDagSnapshot(),
            ancestors: [],
        };

        const singleTarget = document.createElement('div');
        document.body.appendChild(singleTarget);
        const unmountSingle = clientMod.mountScmPane(singleTarget, {
            snapshot: dagSnap,
            workspaceRoot: '/mock/repo',
        });
        try {
            expect(singleTarget.textContent).toContain('branch A commit');
            expect(singleTarget.textContent).toContain('branch B commit');
        } finally {
            unmountSingle();
            singleTarget.remove();
        }

        const multiTarget = document.createElement('div');
        document.body.appendChild(multiTarget);
        const unmountMulti = clientMod.mountScmPane(multiTarget, {
            snapshot: dagSnap,
            workspaceRoot: '/mock/repo',
            repositories: [
                { workspaceRoot: '/mock/repo', snapshot: dagSnap },
                { workspaceRoot: '/mock/repo-2', snapshot: secondSnap },
            ],
        });
        try {
            expect(multiTarget.querySelectorAll('.scm-repository-section')).toHaveLength(2);
            expect(multiTarget.textContent).toContain('branch A commit');
            expect(multiTarget.textContent).toContain('branch B commit');
        } finally {
            unmountMulti();
            multiTarget.remove();
        }
    });
});
