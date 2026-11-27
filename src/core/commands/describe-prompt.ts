/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import { t } from '../l10n';
import { maybeFormatDescriptionOnSave } from './command-utils';

export interface DescribePromptPayload {
    initialValue?: string;
}

export async function describePromptCommand(ctx: CommandContext, payload?: DescribePromptPayload): Promise<void> {
    try {
        const { jj } = ctx.repo;
        const defaultValue = payload?.initialValue || (await jj.getDescription('@'));

        const input = await ctx.host.ui.showInputBox({
            prompt: t('Set description'),
            placeHolder: t('Description of the changes...'),
            value: defaultValue,
        });

        if (input === undefined) {
            return;
        }

        const description = await maybeFormatDescriptionOnSave(input, ctx);
        await ctx.host.ui.withProgress(t('Setting description...'), () => jj.describe(description));
        await ctx.repo.refresh({ reason: 'after describe' });
    } catch (err: unknown) {
        await showJjError(ctx.host.ui, err, t('Error setting description'), ctx.repo.jj, ctx.log);
    }
}
