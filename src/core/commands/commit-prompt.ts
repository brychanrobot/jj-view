/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { maybeFormatDescriptionOnSave } from './command-utils';

export interface CommitPromptPayload {
    initialValue?: string;
}

export async function commitPromptCommand(ctx: CommandContext, payload?: CommitPromptPayload): Promise<void> {
    try {
        const { jj } = ctx.repo;
        const defaultValue = payload?.initialValue || (await jj.getDescription('@'));

        const input = await ctx.host.ui.showInputBox({
            prompt: t('Commit message'),
            placeHolder: t('Description of the change...'),
            value: defaultValue,
        });

        if (input === undefined) {
            return;
        }

        const message = await maybeFormatDescriptionOnSave(input, ctx);
        await ctx.host.ui.withProgress(t('Committing...'), () => jj.commit(message));
        await ctx.repo.refresh({ reason: 'after commit' });
    } catch (err: unknown) {
        await showJjError(ctx.host.ui, err, t('Error committing change'), ctx.repo.jj, ctx.log);
    }
}
