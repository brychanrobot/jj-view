/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CodeForgeAuthManager } from '../../../src/core/code-forge-auth';
import { MANUAL_REFRESH_REASON } from '../../../src/core/code-forge-service';
import { abandonCommand } from '../../../src/core/commands/abandon';
import { absorbCommand } from '../../../src/core/commands/absorb';
import { setBookmarkCommand } from '../../../src/core/commands/bookmark';
import { advanceBookmarkCommand } from '../../../src/core/commands/bookmark-advance';
import { advanceBookmarkAndUploadCommand } from '../../../src/core/commands/bookmark-advance-upload';
import { deleteBookmarkCommand } from '../../../src/core/commands/bookmark-delete';
import {
    ackCommentCommand,
    copyUnresolvedCommentsCommand,
    doneCommentCommand,
    replyAndResolveCommentCommand,
    replyCommentCommand,
    resolveCommentThreadCommand,
    showCommentsCommand,
    unresolveCommentThreadCommand,
} from '../../../src/core/commands/comments';
import { commitCommand } from '../../../src/core/commands/commit';
import { commitPromptCommand } from '../../../src/core/commands/commit-prompt';
import { compareAllFilesWithRevisionCommand } from '../../../src/core/commands/compare-all-files-with-revision';
import { compareFileWithRevisionCommand } from '../../../src/core/commands/compare-file-with-revision';
import { compareWithUploadedCommand } from '../../../src/core/commands/compare-with-uploaded';
import { setDescriptionCommand } from '../../../src/core/commands/describe';
import { describePromptCommand } from '../../../src/core/commands/describe-prompt';
import { showDetailsCommand } from '../../../src/core/commands/details';
import { discardChangeCommand } from '../../../src/core/commands/discard-change';
import { duplicateCommand } from '../../../src/core/commands/duplicate';
import { editCommand } from '../../../src/core/commands/edit';
import { newMergeChangeCommand } from '../../../src/core/commands/merge';
import { openMergeEditorCommand } from '../../../src/core/commands/merge-editor';
import { showMultiFileDiffCommand } from '../../../src/core/commands/multi-diff';
import { newCommand } from '../../../src/core/commands/new';
import { newAfterCommand } from '../../../src/core/commands/new-after';
import { newBeforeCommand } from '../../../src/core/commands/new-before';
import { nextCommand } from '../../../src/core/commands/next';
import { openChangesCommand, openFileCommand } from '../../../src/core/commands/open';
import { pickChangeCommand } from '../../../src/core/commands/pick-change';
import { prevCommand } from '../../../src/core/commands/prev';
import { rebaseOntoSelectedCommand } from '../../../src/core/commands/rebase';
import { redoCommand } from '../../../src/core/commands/redo';
import { refreshCommand } from '../../../src/core/commands/refresh';
import { copyRemoteFileUrlCommand, openFileOnRemoteCommand } from '../../../src/core/commands/remote-file-url';
import { restoreCommand } from '../../../src/core/commands/restore';
import { restoreFileFromRevisionCommand } from '../../../src/core/commands/restore-file-from-revision';
import { simplifyParentsCommand } from '../../../src/core/commands/simplify-parents';
import { splitFilesAfterCommand, splitFilesBeforeCommand } from '../../../src/core/commands/split-files';
import {
    squashFilesIntoAncestorCommand,
    squashFilesIntoChildCommand,
    squashFilesIntoParentCommand,
} from '../../../src/core/commands/squash-files';
import {
    completeSquashRevisionCommand,
    squashRevisionIntoAncestorCommand,
    squashRevisionIntoAncestorKeepMessageCommand,
    squashRevisionIntoParentCommand,
    squashRevisionIntoParentKeepMessageCommand,
} from '../../../src/core/commands/squash-revision';
import {
    squashHunkIntoParentCommand,
    squashSelectionIntoParentCommand,
} from '../../../src/core/commands/squash-selection';
import { syncCommand } from '../../../src/core/commands/sync';
import { disableDiffEditingCommand, enableDiffEditingCommand } from '../../../src/core/commands/toggle-diff-editable';
import { undoCommand } from '../../../src/core/commands/undo';
import { uploadCommand } from '../../../src/core/commands/upload';
import { uploadStackCommand } from '../../../src/core/commands/upload-stack';
import { viewFileAtRevisionCommand } from '../../../src/core/commands/view-file-at-revision';
import { workspaceAddCommand } from '../../../src/core/commands/workspace-add';
import { workspaceDeleteCommand } from '../../../src/core/commands/workspace-delete';
import { workspaceForgetCommand } from '../../../src/core/commands/workspace-forget';
import {
    workspaceOpenInCurrentWindowCommand,
    workspaceOpenInNewWindowCommand,
} from '../../../src/core/commands/workspace-open';
import type { CommentsManager } from '../../../src/core/comments-manager';
import type { LogViewController } from '../../../src/core/controllers/log-view-controller';
import { BaseCommandContext, type CommandContext } from '../../../src/core/host/command-context';
import type { HostEnvironment } from '../../../src/core/host/host-environment';
import { TOGGLEABLE_COMMIT_ACTIONS } from '../../../src/core/host/ipc/log-view-schemas';
import { resolveRepository } from '../../../src/core/host/ui-helpers';
import type { JjProcessTracker } from '../../../src/core/jj-process-tracker';
import type { JjRepository } from '../../../src/core/jj-repository';
import type { JjRepositoryManager } from '../../../src/core/jj-repository-manager';
import { t } from '../../../src/core/l10n';
import type { ScmModel } from '../../../src/core/scm-model';
import type { LoggerChannel } from '../../../src/utils/output-channel';
import { createAbandonPayload } from './payloads/abandon.payload';
import { createAbsorbPayload } from './payloads/absorb.payload';
import { createSetBookmarkPayload } from './payloads/bookmark.payload';
import { createAdvanceBookmarkPayload } from './payloads/bookmark-advance.payload';
import { createAdvanceBookmarkAndUploadPayload } from './payloads/bookmark-advance-upload.payload';
import { createDeleteBookmarkPayload } from './payloads/bookmark-delete.payload';
import {
    createAckCommentPayload,
    createDoneCommentPayload,
    createReplyAndResolveCommentPayload,
    createReplyCommentPayload,
    createResolveCommentThreadPayload,
    createShowCommentsPayload,
    createUnresolveCommentThreadPayload,
} from './payloads/comments.payload';
import { createCommitPayload, createCommitPromptPayload } from './payloads/commit.payload';
import { createCompareAllFilesWithRevisionPayload } from './payloads/compare-all-files-with-revision.payload';
import { createCompareFileWithRevisionPayload } from './payloads/compare-file-with-revision.payload';
import { createCompareWithUploadedPayload } from './payloads/compare-with-uploaded.payload';
import { createCompleteSquashRevisionPayload } from './payloads/complete-squash-revision.payload';
import { createDescribePromptPayload, createSetDescriptionPayload } from './payloads/describe.payload';
import { createShowDetailsPayload } from './payloads/details.payload';
import { createDiscardChangePayload } from './payloads/discard-change.payload';
import { createDuplicatePayload } from './payloads/duplicate.payload';
import { createEditPayload } from './payloads/edit.payload';
import { createNewMergeChangePayload } from './payloads/merge.payload';
import { createOpenMergeEditorPayload } from './payloads/merge-editor.payload';
import { createShowMultiFileDiffPayload } from './payloads/multi-diff.payload';
import { createNewPayload } from './payloads/new.payload';
import { createNewAfterPayload } from './payloads/new-after.payload';
import { createNewBeforePayload } from './payloads/new-before.payload';
import { createOpenChangesPayload, createOpenFilePayload } from './payloads/open.payload';
import { createPickChangePayload } from './payloads/pick-change.payload';
import { createRebaseOntoSelectedPayload } from './payloads/rebase.payload';
import { createRemoteFileUrlPayload } from './payloads/remote-file-url.payload';
import { createRestorePayload } from './payloads/restore.payload';
import { createRestoreFileFromRevisionPayload } from './payloads/restore-file-from-revision.payload';
import { createSimplifyParentsPayload } from './payloads/simplify-parents.payload';
import { createSplitFilesPayload } from './payloads/split-files.payload';
import {
    createSquashFilesIntoAncestorPayload,
    createSquashFilesIntoChildPayload,
    createSquashFilesIntoParentPayload,
} from './payloads/squash-files.payload';
import {
    createSquashRevisionIntoAncestorPayload,
    createSquashRevisionIntoParentPayload,
} from './payloads/squash-revision.payload';
import {
    createSquashHunkIntoParentPayload,
    createSquashSelectionIntoParentPayload,
} from './payloads/squash-selection.payload';
import { createToggleDiffEditablePayload } from './payloads/toggle-diff-editable.payload';
import { createUploadPayload, createUploadStackPayload } from './payloads/upload.payload';
import { createViewFileAtRevisionPayload } from './payloads/view-file-at-revision.payload';
import {
    createWorkspaceDeletePayload,
    createWorkspaceForgetPayload,
    createWorkspaceOpenInCurrentWindowPayload,
    createWorkspaceOpenInNewWindowPayload,
} from './payloads/workspace.payload';

export interface RegisterWebCommandsOptions {
    repositoryManager: JjRepositoryManager;
    hostEnvironment: HostEnvironment;
    logger: LoggerChannel;
    scmModel: ScmModel;
    getScmModel?: (repo: JjRepository) => ScmModel | undefined;
    logViewController?: LogViewController;
    authManager?: CodeForgeAuthManager;
    commentsManager?: CommentsManager;
    processTracker?: JjProcessTracker;
}

export function registerWebCommands(options: RegisterWebCommandsOptions): void {
    const {
        repositoryManager,
        hostEnvironment,
        logger,
        scmModel,
        getScmModel,
        logViewController,
        authManager,
        commentsManager,
        processTracker,
    } = options;

    function getActiveRepo(args?: unknown[]): JjRepository | undefined {
        const resolved =
            typeof repositoryManager.getRepositoryForUri === 'function'
                ? resolveRepository(repositoryManager, { args, host: hostEnvironment })
                : undefined;
        return resolved ?? repositoryManager.focusedRepository ?? repositoryManager.repositories[0] ?? scmModel.repo;
    }

    function getScmForRepo(repo: JjRepository): ScmModel {
        return getScmModel?.(repo) ?? scmModel;
    }

    function createCmdContext(repo: JjRepository): CommandContext {
        return new BaseCommandContext(repo, hostEnvironment, logger, commentsManager);
    }

    function registerWithPayload<TPayload, TReturn = unknown>(
        commandId: string,
        payloadCreator: (args: unknown[], hostEnvironment?: HostEnvironment, activeScmModel?: ScmModel) => TPayload,
        handler: (ctx: CommandContext, payload: TPayload) => Promise<TReturn>,
        commandOptions?: { refresh?: boolean },
    ): void {
        hostEnvironment.commands.registerCommand(commandId, async (...args: unknown[]) => {
            const repo = getActiveRepo(args);
            if (!repo) {
                logger.error(`[Command Error] No active repository for command: ${commandId}`);
                await hostEnvironment.ui.showErrorMessage(t('No active repository for command: {0}', commandId));
                return;
            }
            repositoryManager.setFocusedRepository?.(repo);
            const activeScm = getScmForRepo(repo);
            const ctx = createCmdContext(repo);
            const payload = payloadCreator(args, hostEnvironment, activeScm);
            const result = await handler(ctx, payload);
            if (commandOptions?.refresh !== false) {
                await repo.refresh();
            }
            return result;
        });
    }

    function registerDirect<TReturn = unknown>(
        commandId: string,
        handler: (ctx: CommandContext, ...args: unknown[]) => Promise<TReturn>,
        commandOptions?: { refresh?: boolean },
    ): void {
        hostEnvironment.commands.registerCommand(commandId, async (...args: unknown[]) => {
            const repo = getActiveRepo(args);
            if (!repo) {
                logger.error(`[Command Error] No active repository for command: ${commandId}`);
                await hostEnvironment.ui.showErrorMessage(t('No active repository for command: {0}', commandId));
                return;
            }
            repositoryManager.setFocusedRepository?.(repo);
            const ctx = createCmdContext(repo);
            const result = await handler(ctx, ...args);
            if (commandOptions?.refresh !== false) {
                await repo.refresh();
            }
            return result;
        });
    }

    // 1. Navigation & Focus Commands
    hostEnvironment.commands.registerCommand('jj-view.focusRepository', async (...args: unknown[]) => {
        const repo = getActiveRepo(args);
        if (repo) {
            repositoryManager.setFocusedRepository?.(repo);
        }
    });

    hostEnvironment.commands.registerCommand('jj-view.focusDescriptionInput', async () => {
        await hostEnvironment.nav.focusScmInput?.();
    });

    // 2. Commit, Describe, New
    registerWithPayload('jj-view.new', createNewPayload, newCommand);
    registerWithPayload('jj-view.newNoEdit', (args) => ({ ...createNewPayload(args), noEdit: true }), newCommand);
    registerWithPayload('jj-view.newMergeChange', createNewMergeChangePayload, newMergeChangeCommand);
    registerWithPayload('jj-view.newBefore', createNewBeforePayload, newBeforeCommand);
    registerWithPayload(
        'jj-view.newBeforeNoEdit',
        (args) => ({ ...createNewBeforePayload(args), noEdit: true }),
        newBeforeCommand,
    );
    registerWithPayload('jj-view.newAfter', createNewAfterPayload, newAfterCommand);
    registerWithPayload(
        'jj-view.newAfterNoEdit',
        (args) => ({ ...createNewAfterPayload(args), noEdit: true }),
        newAfterCommand,
    );

    registerWithPayload(
        'jj-view.commit',
        (args, _host, activeScm) => createCommitPayload(args, activeScm ?? scmModel),
        commitCommand,
    );

    registerWithPayload(
        'jj-view.commitPrompt',
        (args, _host, activeScm) => createCommitPromptPayload(args, activeScm ?? scmModel),
        commitPromptCommand,
    );

    registerWithPayload(
        'jj-view.setDescription',
        (args, _host, activeScm) => createSetDescriptionPayload(args, activeScm ?? scmModel),
        setDescriptionCommand,
    );

    registerWithPayload(
        'jj-view.describePrompt',
        (args, _host, activeScm) => createDescribePromptPayload(args, activeScm ?? scmModel),
        describePromptCommand,
    );
    registerWithPayload(
        'jj-view.describe',
        (args, _host, activeScm) => createSetDescriptionPayload(args, activeScm ?? scmModel),
        setDescriptionCommand,
    );

    // 3. Status, Refresh, Undo, Redo, Prev, Next
    registerDirect('jj-view.refresh', refreshCommand, { refresh: false });
    registerDirect('jj-view.undo', undoCommand);
    registerDirect('jj-view.redo', redoCommand);
    registerDirect('jj-view.prev', prevCommand);
    registerDirect('jj-view.next', nextCommand);

    // 4. Working Copy File Operations
    registerWithPayload('jj-view.restore', createRestorePayload, restoreCommand);
    registerWithPayload('jj-view.discardChange', createDiscardChangePayload, discardChangeCommand);
    registerWithPayload('jj-view.openFile', createOpenFilePayload, openFileCommand);
    registerWithPayload('jj-view.enableDiffEditing', createToggleDiffEditablePayload, enableDiffEditingCommand);
    registerWithPayload('jj-view.disableDiffEditing', createToggleDiffEditablePayload, disableDiffEditingCommand);
    registerWithPayload('jj-view.openChanges', createOpenChangesPayload, openChangesCommand);
    registerWithPayload('jj-view.pickChange', createPickChangePayload, pickChangeCommand, { refresh: false });
    registerWithPayload('vscode.diff', createOpenChangesPayload, openChangesCommand);
    registerWithPayload('jj-view.openMergeEditor', createOpenMergeEditorPayload, openMergeEditorCommand);

    // 5. Revision Manipulation
    registerWithPayload(
        'jj-view.abandon',
        (args, _host, activeScm) => createAbandonPayload(args, (activeScm ?? scmModel).getSelectedCommitIds()),
        abandonCommand,
    );
    registerWithPayload('jj-view.edit', createEditPayload, editCommand);
    registerWithPayload('jj-view.duplicate', createDuplicatePayload, duplicateCommand);
    registerWithPayload(
        'jj-view.rebaseOntoSelected',
        (args, _host, activeScm) =>
            createRebaseOntoSelectedPayload(args, (activeScm ?? scmModel).getSelectedCommitIds()),
        rebaseOntoSelectedCommand,
    );
    registerWithPayload(
        'jj-view.simplifyParents',
        (args, _host, activeScm) => createSimplifyParentsPayload(args, (activeScm ?? scmModel).getSelectedCommitIds()),
        simplifyParentsCommand,
    );
    registerWithPayload('jj-view.absorb', createAbsorbPayload, absorbCommand);

    // 6. Squashing
    registerWithPayload(
        'jj-view.squashRevisionIntoParent',
        createSquashRevisionIntoParentPayload,
        squashRevisionIntoParentCommand,
    );
    registerWithPayload(
        'jj-view.squashRevisionIntoParentKeepMessage',
        createSquashRevisionIntoParentPayload,
        squashRevisionIntoParentKeepMessageCommand,
    );
    registerWithPayload(
        'jj-view.squashRevisionIntoAncestor',
        createSquashRevisionIntoAncestorPayload,
        squashRevisionIntoAncestorCommand,
    );
    registerWithPayload(
        'jj-view.squashRevisionIntoAncestorKeepMessage',
        createSquashRevisionIntoAncestorPayload,
        squashRevisionIntoAncestorKeepMessageCommand,
    );
    registerWithPayload(
        'jj-view.completeSquashRevision',
        createCompleteSquashRevisionPayload,
        completeSquashRevisionCommand,
    );
    registerWithPayload(
        'jj-view.squashFilesIntoParent',
        createSquashFilesIntoParentPayload,
        squashFilesIntoParentCommand,
    );
    registerWithPayload(
        'jj-view.squashFilesIntoAncestor',
        createSquashFilesIntoAncestorPayload,
        squashFilesIntoAncestorCommand,
    );
    registerWithPayload('jj-view.squashFilesIntoChild', createSquashFilesIntoChildPayload, squashFilesIntoChildCommand);
    registerWithPayload('jj-view.splitFilesBefore', createSplitFilesPayload, splitFilesBeforeCommand);
    registerWithPayload('jj-view.splitFilesAfter', createSplitFilesPayload, splitFilesAfterCommand);
    registerWithPayload(
        'jj-view.squashSelectionIntoParent',
        createSquashSelectionIntoParentPayload,
        squashSelectionIntoParentCommand,
    );
    registerWithPayload('jj-view.squashHunkIntoParent', createSquashHunkIntoParentPayload, squashHunkIntoParentCommand);

    // 7. Bookmarks & Remote Upload
    registerWithPayload('jj-view.setBookmark', createSetBookmarkPayload, setBookmarkCommand);
    registerWithPayload('jj-view.advanceBookmark', createAdvanceBookmarkPayload, advanceBookmarkCommand);
    registerWithPayload(
        'jj-view.advanceBookmarkAndUpload',
        createAdvanceBookmarkAndUploadPayload,
        advanceBookmarkAndUploadCommand,
    );
    registerWithPayload('jj-view.deleteBookmark', createDeleteBookmarkPayload, deleteBookmarkCommand);
    registerWithPayload('jj-view.upload', createUploadPayload, uploadCommand);
    registerWithPayload('jj-view.uploadStack', createUploadStackPayload, uploadStackCommand);
    registerDirect('jj-view.sync', syncCommand);

    // 8. Details & Multi-Diff
    registerWithPayload('jj-view.showDetails', createShowDetailsPayload, showDetailsCommand);
    registerWithPayload('jj-view.showMultiFileDiff', createShowMultiFileDiffPayload, showMultiFileDiffCommand);
    registerWithPayload('jj-view.compareWithUploaded', createCompareWithUploadedPayload, compareWithUploadedCommand);
    registerWithPayload(
        'jj-view.compareWithWorkingCopy',
        createCompareAllFilesWithRevisionPayload,
        compareAllFilesWithRevisionCommand,
    );
    registerWithPayload(
        'jj-view.compareFileWith',
        createCompareFileWithRevisionPayload,
        compareFileWithRevisionCommand,
    );
    registerWithPayload('jj-view.viewFileAtRevision', createViewFileAtRevisionPayload, viewFileAtRevisionCommand);
    registerWithPayload(
        'jj-view.restoreFileFrom',
        createRestoreFileFromRevisionPayload,
        restoreFileFromRevisionCommand,
    );
    registerWithPayload('jj-view.openFileOnRemote', createRemoteFileUrlPayload, openFileOnRemoteCommand, {
        refresh: false,
    });
    registerWithPayload('jj-view.copyRemoteFileUrl', createRemoteFileUrlPayload, copyRemoteFileUrlCommand, {
        refresh: false,
    });

    // 9. Workspaces
    registerDirect('jj-view.workspaceAdd', workspaceAddCommand);
    registerWithPayload('jj-view.workspaceForget', createWorkspaceForgetPayload, workspaceForgetCommand);
    registerWithPayload('jj-view.workspaceDelete', createWorkspaceDeletePayload, workspaceDeleteCommand);
    registerWithPayload(
        'jj-view.workspaceOpenInCurrentWindow',
        createWorkspaceOpenInCurrentWindowPayload,
        workspaceOpenInCurrentWindowCommand,
    );
    registerWithPayload(
        'jj-view.workspaceOpenInNewWindow',
        createWorkspaceOpenInNewWindowPayload,
        workspaceOpenInNewWindowCommand,
    );

    // 10. Comments
    registerWithPayload('jj-view.showComments', createShowCommentsPayload, showCommentsCommand);
    registerWithPayload('jj-view.ackComment', createAckCommentPayload, ackCommentCommand);
    registerWithPayload('jj-view.doneComment', createDoneCommentPayload, doneCommentCommand);
    registerWithPayload(
        'jj-view.replyAndResolveComment',
        createReplyAndResolveCommentPayload,
        replyAndResolveCommentCommand,
    );
    registerWithPayload('jj-view.replyComment', createReplyCommentPayload, replyCommentCommand);
    registerWithPayload('jj-view.resolveCommentThread', createResolveCommentThreadPayload, resolveCommentThreadCommand);
    registerWithPayload(
        'jj-view.unresolveCommentThread',
        createUnresolveCommentThreadPayload,
        unresolveCommentThreadCommand,
    );
    registerDirect('jj-view.copyUnresolvedComments', copyUnresolvedCommentsCommand);

    // 11. Settings, Process Monitor & Auth
    hostEnvironment.commands.registerCommand('jj-view.openSettings', async (settingId?: string) => {
        await hostEnvironment.nav.openSettings(settingId);
    });
    hostEnvironment.commands.registerCommand('workbench.action.openSettings', async (settingId?: string) => {
        await hostEnvironment.nav.openSettings(settingId);
    });
    hostEnvironment.commands.registerCommand('jj-view.checkForUpdates', async () => {
        return hostEnvironment.system?.checkUpdate?.({ force: true });
    });
    hostEnvironment.commands.registerCommand('jj-view.installUpdate', async () => {
        return hostEnvironment.system?.applyUpdate?.();
    });
    hostEnvironment.commands.registerCommand('jj-view.showProcessMonitor', async () => {});
    hostEnvironment.commands.registerCommand('jj-view.killProcess', async (opId?: unknown) => {
        if (typeof opId === 'number') {
            processTracker?.cancelProcess(opId);
        }
    });
    hostEnvironment.commands.registerCommand('jj-view.killAllProcesses', async () => {
        processTracker?.cancelAllProcesses();
    });
    hostEnvironment.commands.registerCommand('jj-view.clearProcessHistory', async () => {
        processTracker?.clearHistory();
    });
    hostEnvironment.commands.registerCommand('jj-view.manageAuth', async () => {
        const repo = getActiveRepo();
        const activeProvider = repo?.codeForge.activeProvider;
        if (!activeProvider) {
            await hostEnvironment.ui.showErrorMessage(t('No active code forge provider detected.'));
            return;
        }
        if (!activeProvider.isAuthManageable) {
            await hostEnvironment.ui.showInformation(
                t('Authentication management is not supported for {0}.', activeProvider.displayName),
            );
            return;
        }

        const providerId = activeProvider.authScopeId ?? activeProvider.id;
        const isSkipped = authManager ? await authManager.isAuthSkipped(providerId) : false;
        const items: { label: string; description?: string; detail?: string; execute: () => Promise<void> }[] = [];

        if (authManager && !(await activeProvider.hasAuth?.())) {
            items.push({
                label: isSkipped
                    ? `$(pass) ${t('Enable Authentication Prompts')}`
                    : `$(circle-slash) ${t('Disable Authentication Prompts')}`,
                description: isSkipped
                    ? t('Currently disabled (skipped) for {0}', activeProvider.displayName)
                    : t('Currently enabled for {0}', activeProvider.displayName),
                execute: async () => {
                    await authManager.setAuthSkipped(providerId, !isSkipped);
                    void hostEnvironment.ui.showInformation(
                        !isSkipped
                            ? t('Authentication prompts for {0} have been disabled.', activeProvider.displayName)
                            : t('Authentication prompts for {0} have been enabled.', activeProvider.displayName),
                    );
                    repo?.codeForge.forceRefresh();
                },
            });
        }

        for (const item of (await activeProvider.getAuthManageItems?.()) ?? []) {
            items.push({
                label: item.label,
                description: item.description,
                detail: item.detail,
                execute: () => item.execute(),
            });
        }

        if (authManager) {
            items.push({
                label: `$(refresh) ${t('Reset All Preferences')}`,
                description: t('Reset auth preferences for all code forge providers'),
                execute: async () => {
                    await authManager.resetAllChoices();
                    void hostEnvironment.ui.showInformation(t('Authentication preferences have been reset.'));
                    repo?.codeForge.forceRefresh();
                },
            });
        }

        const choice = await hostEnvironment.ui.showQuickPick(items, {
            placeHolder: t('Manage Authentication for {0}', activeProvider.displayName),
        });

        if (!choice) {
            return;
        }

        await choice.execute();
    });

    // 12. Log & Graph Actions
    if (logViewController) {
        for (const actionId of TOGGLEABLE_COMMIT_ACTIONS) {
            hostEnvironment.commands.registerCommand(`jj-view.hideCommitAction.${actionId}`, () =>
                logViewController.toggleAction(actionId),
            );
            hostEnvironment.commands.registerCommand(`jj-view.toggleCommitAction.${actionId}.on`, () =>
                logViewController.toggleAction(actionId),
            );
            hostEnvironment.commands.registerCommand(`jj-view.toggleCommitAction.${actionId}.off`, () =>
                logViewController.toggleAction(actionId),
            );
        }
    }

    hostEnvironment.commands.registerCommand('jj-view.refreshGraph', async () => {
        if (logViewController) {
            await logViewController.refresh(MANUAL_REFRESH_REASON);
            return;
        }
        const repo = getActiveRepo();
        await repo?.refresh({ reason: MANUAL_REFRESH_REASON });
    });
    hostEnvironment.commands.registerCommand('jj-view.refreshLog', async () => {
        await logViewController?.refresh(MANUAL_REFRESH_REASON);
    });
}
