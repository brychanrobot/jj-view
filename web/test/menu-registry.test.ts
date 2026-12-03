/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ContextKeyService } from '../src/menu/context-key-service';
import { MenuRegistry, parseMenuGroup, resolveIconClass } from '../src/menu/menu-registry';

describe('ContextKeyService', () => {
    it('sets, gets, and deletes keys', () => {
        const service = new ContextKeyService();
        service.set('jj.parentMutable', true);
        expect(service.get('jj.parentMutable')).toBe(true);
        expect(service.get('unknown.key')).toBeUndefined();

        service.delete('jj.parentMutable');
        expect(service.get('jj.parentMutable')).toBeUndefined();
    });

    it('inherits parent keys in scoped child service', () => {
        const parent = new ContextKeyService();
        parent.set('theme', 'dark');
        parent.set('repoRoot', '/mock/repo');

        const child = parent.createScoped({ scmResourceState: 'jj.resource.allowOpen' });

        expect(child.get('theme')).toBe('dark');
        expect(child.get('repoRoot')).toBe('/mock/repo');
        expect(child.get('scmResourceState')).toBe('jj.resource.allowOpen');
        expect(parent.get('scmResourceState')).toBeUndefined();
    });

    it('overrides parent key locally in scoped child without altering parent', () => {
        const parent = new ContextKeyService();
        parent.set('openDiffOnClick', true);

        const child = parent.createScoped({ openDiffOnClick: false });
        expect(child.get('openDiffOnClick')).toBe(false);
        expect(parent.get('openDiffOnClick')).toBe(true);
    });

    it('fires onDidChangeContext event on key changes', () => {
        const parent = new ContextKeyService();
        const child = parent.createScoped();

        let parentFired = 0;
        let childFired = 0;

        parent.onDidChangeContext(() => {
            parentFired++;
        });
        child.onDidChangeContext(() => {
            childFired++;
        });

        parent.set('key1', 'val1');
        expect(parentFired).toBe(1);
        expect(childFired).toBe(1);

        child.set('localKey', 'localVal');
        expect(parentFired).toBe(1);
        expect(childFired).toBe(2);
    });
});

describe('MenuRegistry & Icon Resolution', () => {
    it('resolves standard and custom codicon classes', () => {
        expect(resolveIconClass('$(plus)')).toBe('codicon codicon-plus');
        expect(resolveIconClass('$(check)')).toBe('codicon codicon-check');
        expect(resolveIconClass('$(jj-icon-squash-into)')).toBe('codicon jj-icon-squash-into');
        expect(resolveIconClass('$(jj-icon-workspace-add)')).toBe(
            'codicon codicon-new-collection codicon-jj-icon-workspace-add jj-icon-workspace-add',
        );
        expect(resolveIconClass(undefined)).toBeUndefined();
    });

    it('parses group string with order and inline detection', () => {
        expect(parseMenuGroup('inline@3')).toEqual({
            groupName: 'inline',
            order: 3,
            isInline: true,
        });
        expect(parseMenuGroup('navigation@1')).toEqual({
            groupName: 'navigation',
            order: 1,
            isInline: true,
        });
        expect(parseMenuGroup('1_diff@2')).toEqual({
            groupName: '1_diff',
            order: 2,
            isInline: false,
        });
        expect(parseMenuGroup('')).toEqual({
            groupName: 'default',
            order: 0,
            isInline: false,
        });
    });

    it('resolves scm/title inline actions filtered by context keys', () => {
        const registry = new MenuRegistry();
        const context = new ContextKeyService();

        // Default state: scmProviderCount is 1, so focusRepository should not be visible
        let actions = registry.getInlineActions('scm/title', context);
        let commands = actions.map((a) => a.command);
        expect(commands).toContain('jj-view.new');
        expect(commands).toContain('jj-view.setDescription');
        expect(commands).toContain('jj-view.commit');
        expect(commands).toContain('jj-view.refresh');
        expect(commands).not.toContain('jj-view.focusRepository');

        // With multiple providers: focusRepository becomes visible
        context.set('scmProvider', 'jj');
        context.set('scm.providerCount', 2);
        actions = registry.getInlineActions('scm/title', context);
        commands = actions.map((a) => a.command);
        expect(commands).toContain('jj-view.focusRepository');
    });

    it('resolves scm/resourceGroup/context inline actions matching capability flags', () => {
        const registry = new MenuRegistry();
        const rootContext = new ContextKeyService();

        // Working Copy group with allowShowMultiFileDiff, allowAbandon, allowSquash
        const wcContext = rootContext.createScoped({
            scmResourceGroupState:
                'jj.group.workingCopy jj.group.allowShowMultiFileDiff jj.group.allowAbandon jj.group.allowSquash',
        });

        const actions = registry.getInlineActions('scm/resourceGroup/context', wcContext);
        const commands = actions.map((a) => a.command);

        expect(commands).toContain('jj-view.showMultiFileDiff');
        expect(commands).toContain('jj-view.abandon');
        expect(commands).toContain('jj-view.squashRevisionIntoAncestor');
        expect(commands).toContain('jj-view.squashRevisionIntoParent');
        expect(commands).not.toContain('jj-view.absorb');
        expect(commands).not.toContain('jj-view.edit');

        // Verify order
        const diffIdx = commands.indexOf('jj-view.showMultiFileDiff');
        const abandonIdx = commands.indexOf('jj-view.abandon');
        const squashParentIdx = commands.indexOf('jj-view.squashRevisionIntoParent');
        expect(diffIdx).toBeLessThan(abandonIdx);
        expect(abandonIdx).toBeLessThan(squashParentIdx);

        // Keep-message variants are non-inline context actions, not inline hover buttons
        expect(commands).not.toContain('jj-view.squashRevisionIntoParentKeepMessage');
        expect(commands).not.toContain('jj-view.squashRevisionIntoAncestorKeepMessage');
    });

    it('resolves scm/resourceGroup/context non-inline keep-message squash actions when allowSquash is set', () => {
        const registry = new MenuRegistry();
        const rootContext = new ContextKeyService();

        const allowSquashContext = rootContext.createScoped({
            scmResourceGroupState: 'jj.group.workingCopy jj.group.allowSquash',
        });
        const groupsWithSquash = registry.getContextActions('scm/resourceGroup/context', allowSquashContext);
        const modGroup = groupsWithSquash.find((g) => g.groupName === '1_modification');
        expect(modGroup?.items.map((i) => i.command)).toEqual([
            'jj-view.squashRevisionIntoParentKeepMessage',
            'jj-view.squashRevisionIntoAncestorKeepMessage',
        ]);

        const noSquashContext = rootContext.createScoped({
            scmResourceGroupState: 'jj.group.workingCopy jj.group.allowAbandon',
        });
        const groupsWithoutSquash = registry.getContextActions('scm/resourceGroup/context', noSquashContext);
        const allWithoutSquash = groupsWithoutSquash.flatMap((g) => g.items.map((i) => i.command));
        expect(allWithoutSquash).not.toContain('jj-view.squashRevisionIntoParentKeepMessage');
        expect(allWithoutSquash).not.toContain('jj-view.squashRevisionIntoAncestorKeepMessage');
    });

    it('resolves webview/context keep-message squash actions under 4_changes when jj.canSquash is true', () => {
        const registry = new MenuRegistry();
        const rootContext = new ContextKeyService();

        const squashableCommit = rootContext.createScoped({
            webviewSection: 'commit',
            'jj.canDuplicate': true,
            'jj.canAbandon': true,
            'jj.canAbsorb': true,
            'jj.canSquash': true,
        });
        const groups = registry.getContextActions('webview/context', squashableCommit);
        const changesGroup = groups.find((g) => g.groupName === '4_changes');
        expect(changesGroup?.items.map((i) => i.command)).toEqual([
            'jj-view.duplicate',
            'jj-view.abandon',
            'jj-view.absorb',
            'jj-view.squashRevisionIntoParentKeepMessage',
            'jj-view.squashRevisionIntoAncestorKeepMessage',
        ]);

        const nonSquashableCommit = rootContext.createScoped({
            webviewSection: 'commit',
            'jj.canSquash': false,
        });
        const hiddenGroups = registry.getContextActions('webview/context', nonSquashableCommit);
        const hiddenCommands = hiddenGroups.flatMap((g) => g.items.map((i) => i.command));
        expect(hiddenCommands).not.toContain('jj-view.squashRevisionIntoParentKeepMessage');
        expect(hiddenCommands).not.toContain('jj-view.squashRevisionIntoAncestorKeepMessage');
    });

    it('resolves scm/resourceState/context actions toggling openFile and openChanges based on openDiffOnClick', () => {
        const registry = new MenuRegistry();
        const rootContext = new ContextKeyService();

        // Case A: openDiffOnClick is true
        rootContext.set('jj.openDiffOnClick', true);
        const itemContextA = rootContext.createScoped({
            scmResourceState: 'jj.resource.allowOpen jj.resource.allowRestore jj.resource.allowSquashIntoParent',
        });

        let actions = registry.getInlineActions('scm/resourceState/context', itemContextA);
        let commands = actions.map((a) => a.command);

        // When openDiffOnClick is true, inline button is "Open File in Working Copy" (since click already opens diff)
        expect(commands).toContain('jj-view.openFile');
        expect(commands).not.toContain('jj-view.openChanges');
        expect(commands).toContain('jj-view.restore');
        expect(commands).toContain('jj-view.squashFilesIntoParent');

        // Case B: openDiffOnClick is false
        rootContext.set('jj.openDiffOnClick', false);
        const itemContextB = rootContext.createScoped({
            scmResourceState: 'jj.resource.allowOpen jj.resource.allowRestore jj.resource.allowSquashIntoParent',
        });

        actions = registry.getInlineActions('scm/resourceState/context', itemContextB);
        commands = actions.map((a) => a.command);

        // When openDiffOnClick is false, inline button is "Open Changes" (diff)
        expect(commands).toContain('jj-view.openChanges');
        expect(commands).not.toContain('jj-view.openFile');
        expect(commands).toContain('jj-view.restore');
    });

    it('resolves context menu groups with getContextActions', () => {
        const registry = new MenuRegistry();
        const rootContext = new ContextKeyService();
        rootContext.set('jj.openDiffOnClick', true);
        const itemContext = rootContext.createScoped({
            scmResourceState: 'jj.resource.allowOpen jj.resource.allowRestore jj.resource.allowSquashIntoParent',
        });

        const groups = registry.getContextActions('scm/resourceState/context', itemContext);
        expect(groups.length).toBeGreaterThan(0);
        const allCommands = groups.flatMap((g) => g.items.map((i) => i.command));
        expect(allCommands).toContain('jj-view.openFile');
        expect(allCommands).toContain('jj-view.restore');
        expect(allCommands).toContain('jj-view.squashFilesIntoParent');
        expect(allCommands).not.toContain('jj-view.splitFilesBefore');
        expect(allCommands).not.toContain('jj-view.splitFilesAfter');

        const splitContext = rootContext.createScoped({
            scmResourceState: 'jj.resource.allowOpen jj.resource.allowRestore jj.resource.allowSplit',
        });
        const splitInlineCommands = registry
            .getInlineActions('scm/resourceState/context', splitContext)
            .map((a) => a.command);
        expect(splitInlineCommands).not.toContain('jj-view.splitFilesBefore');
        expect(splitInlineCommands).not.toContain('jj-view.splitFilesAfter');

        const splitContextCommands = registry
            .getContextActions('scm/resourceState/context', splitContext)
            .flatMap((g) => g.items.map((i) => i.command));
        expect(splitContextCommands).toContain('jj-view.splitFilesBefore');
        expect(splitContextCommands).toContain('jj-view.splitFilesAfter');
    });

    it('resolves view/title inline actions for log view including workspaceAdd', () => {
        const registry = new MenuRegistry();
        const rootContext = new ContextKeyService();
        const logContext = rootContext.createScoped({ view: 'jj-view.logView' });

        const actions = registry.getInlineActions('view/title', logContext);
        const commands = actions.map((a) => a.command);

        expect(commands).toContain('jj-view.undo');
        expect(commands).toContain('jj-view.redo');
        expect(commands).toContain('jj-view.workspaceAdd');
        expect(commands).toContain('jj-view.sync');

        const wsAction = actions.find((a) => a.command === 'jj-view.workspaceAdd');
        expect(wsAction?.title).toBe('Add Workspace');
        expect(wsAction?.iconClass).toContain('jj-icon-workspace-add');
        expect(wsAction?.iconClass).toContain('codicon-new-collection');

        const syncAction = actions.find((a) => a.command === 'jj-view.sync');
        expect(syncAction?.title).toBe('Sync');
        expect(syncAction?.iconClass).toBe('codicon codicon-sync');
    });
    it('resolves jj-view.simplifyParents in webview/context based on jj.canSimplifyParents', () => {
        const registry = new MenuRegistry();
        const cmd = registry.getCommand('jj-view.simplifyParents');
        expect(cmd).toEqual({
            command: 'jj-view.simplifyParents',
            title: 'Simplify Parents',
            category: 'JJ View',
        });

        const rootContext = new ContextKeyService();
        const allowedContext = rootContext.createScoped({
            webviewSection: 'commit',
            'jj.canSimplifyParents': true,
            'jj.canMerge': true,
        });
        const allowedGroups = registry.getContextActions('webview/context', allowedContext);
        const rebaseGroup = allowedGroups.find((g) => g.groupName === '5_rebase');
        expect(rebaseGroup?.items.map((i) => i.command)).toEqual(['jj-view.newMergeChange', 'jj-view.simplifyParents']);

        const disallowedContext = rootContext.createScoped({
            webviewSection: 'commit',
            'jj.canSimplifyParents': false,
        });
        const disallowedCommands = registry
            .getContextActions('webview/context', disallowedContext)
            .flatMap((g) => g.items.map((i) => i.command));
        expect(disallowedCommands).not.toContain('jj-view.simplifyParents');
    });

    it('resolves jj-view.restoreFileFrom in editor/title/context and editor/context for file scheme only', () => {
        const registry = new MenuRegistry();
        const rootContext = new ContextKeyService();

        const cmd = registry.getCommand('jj-view.restoreFileFrom');
        expect(cmd).toEqual({
            command: 'jj-view.restoreFileFrom',
            title: 'Restore File from Revision...',
            category: 'JJ View',
        });

        const fileContext = rootContext.createScoped({ resourceScheme: 'file' });
        const tabGroups = registry.getContextActions('editor/title/context', fileContext);
        const tabJjGroup = tabGroups.find((g) => g.groupName === 'jj-view');
        expect(tabJjGroup?.items.map((i) => i.command)).toEqual([
            'jj-view.compareFileWith',
            'jj-view.viewFileAtRevision',
            'jj-view.restoreFileFrom',
        ]);

        const editorGroups = registry.getContextActions('editor/context', fileContext);
        const editorJjGroup = editorGroups.find((g) => g.groupName === 'jj-view');
        expect(editorJjGroup?.items.map((i) => i.command)).toEqual([
            'jj-view.compareFileWith',
            'jj-view.viewFileAtRevision',
            'jj-view.restoreFileFrom',
        ]);

        const virtualContext = rootContext.createScoped({ resourceScheme: 'jj-view' });
        const virtualTabCommands = registry
            .getContextActions('editor/title/context', virtualContext)
            .flatMap((g) => g.items.map((i) => i.command));
        expect(virtualTabCommands).not.toContain('jj-view.restoreFileFrom');

        const virtualEditorCommands = registry
            .getContextActions('editor/context', virtualContext)
            .flatMap((g) => g.items.map((i) => i.command));
        expect(virtualEditorCommands).not.toContain('jj-view.restoreFileFrom');
    });

    it('resolves toggle diff editability commands for jj-view and jj-edit in editor/title, editor/title/context, and commandPalette', () => {
        const registry = new MenuRegistry();
        const rootContext = new ContextKeyService();

        const viewContext = rootContext.createScoped({ resourceScheme: 'jj-view' });
        const viewTitleActions = registry.getInlineActions('editor/title', viewContext);
        expect(viewTitleActions.map((a) => a.command)).toEqual(['jj-view.enableDiffEditing', 'jj-view.openFile']);
        const viewTabCtx = registry
            .getContextActions('editor/title/context', viewContext)
            .flatMap((g) => g.items.map((i) => i.command));
        expect(viewTabCtx).toContain('jj-view.enableDiffEditing');
        expect(viewTabCtx).not.toContain('jj-view.disableDiffEditing');
        const viewPalette = registry.getMenuItems('commandPalette', viewContext).map((a) => a.command);
        expect(viewPalette).toContain('jj-view.enableDiffEditing');
        expect(viewPalette).not.toContain('jj-view.disableDiffEditing');

        const editContext = rootContext.createScoped({ resourceScheme: 'jj-edit' });
        const editTitleActions = registry.getInlineActions('editor/title', editContext);
        expect(editTitleActions.map((a) => a.command)).toEqual(['jj-view.disableDiffEditing', 'jj-view.openFile']);
        const editTabCtx = registry
            .getContextActions('editor/title/context', editContext)
            .flatMap((g) => g.items.map((i) => i.command));
        expect(editTabCtx).toContain('jj-view.disableDiffEditing');
        expect(editTabCtx).not.toContain('jj-view.enableDiffEditing');
        const editPalette = registry.getMenuItems('commandPalette', editContext).map((a) => a.command);
        expect(editPalette).toContain('jj-view.disableDiffEditing');
        expect(editPalette).not.toContain('jj-view.enableDiffEditing');

        const fileContext = rootContext.createScoped({ resourceScheme: 'file' });
        expect(registry.getInlineActions('editor/title', fileContext)).toEqual([]);
        const filePalette = registry.getMenuItems('commandPalette', fileContext).map((a) => a.command);
        expect(filePalette).not.toContain('jj-view.enableDiffEditing');
        expect(filePalette).not.toContain('jj-view.disableDiffEditing');
    });

    it('resolves jj-view.openFileOnRemote and jj-view.copyRemoteFileUrl across menus', () => {
        const registry = new MenuRegistry();
        const rootContext = new ContextKeyService();

        const noRepoEditor = rootContext.createScoped({ resourceScheme: 'file' });
        expect(
            registry.getContextActions('editor/context', noRepoEditor).flatMap((g) => g.items.map((i) => i.command)),
        ).not.toContain('jj-view.copyRemoteFileUrl');
        expect(
            registry
                .getContextActions('editor/lineNumber/context', noRepoEditor)
                .flatMap((g) => g.items.map((i) => i.command)),
        ).not.toContain('jj-view.copyRemoteFileUrl');

        for (const scheme of ['file', 'jj-view', 'jj-edit']) {
            const ctx = rootContext.createScoped({ 'jj.hasRepository': true, resourceScheme: scheme });
            const editorCmds = registry
                .getContextActions('editor/context', ctx)
                .flatMap((g) => g.items.map((i) => i.command));
            expect(editorCmds).toContain('jj-view.openFileOnRemote');
            expect(editorCmds).toContain('jj-view.copyRemoteFileUrl');

            const lineNumberCmds = registry
                .getContextActions('editor/lineNumber/context', ctx)
                .flatMap((g) => g.items.map((i) => i.command));
            expect(lineNumberCmds).toContain('jj-view.openFileOnRemote');
            expect(lineNumberCmds).toContain('jj-view.copyRemoteFileUrl');

            const paletteCmds = registry.getMenuItems('commandPalette', ctx).map((i) => i.command);
            expect(paletteCmds).toContain('jj-view.openFileOnRemote');
            expect(paletteCmds).toContain('jj-view.copyRemoteFileUrl');
        }

        const scmCtx = rootContext.createScoped({ scmResourceState: 'jj.resource.allowRestore jj.resource.allowOpen' });
        const scmCmds = registry
            .getContextActions('scm/resourceState/context', scmCtx)
            .flatMap((g) => g.items.map((i) => i.command));
        expect(scmCmds).toContain('jj-view.openFileOnRemote');
        expect(scmCmds).toContain('jj-view.copyRemoteFileUrl');
    });
});
