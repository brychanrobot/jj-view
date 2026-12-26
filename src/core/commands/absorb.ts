/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandContext } from '../host/command-context';
import { showJjError } from '../host/ui-helpers';
import type { JjCommandOutput } from '../jj-service';
import { t } from '../l10n';

export interface AbsorbPayload {
    paths?: string[];
    fromRevision?: string;
}

export function formatAbsorbSummary(output: JjCommandOutput): string {
    const raw = [output.stderr.trim(), output.stdout.trim()].filter((part) => part.length > 0).join('\n');
    if (!raw) {
        return t('Absorb completed.');
    }
    const lines = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    // VS Code and standalone web toasts collapse `\n` into spaces, so join lines with explicit punctuation.
    const parts: string[] = [];
    for (const line of lines) {
        const prev = parts[parts.length - 1];
        if (prev?.endsWith(':')) {
            parts[parts.length - 1] = `${prev} ${line}`;
        } else {
            parts.push(line);
        }
    }
    return parts.join('; ');
}

export async function absorbCommand(ctx: CommandContext, payload?: AbsorbPayload): Promise<void> {
    const paths = payload?.paths ?? [];
    const fromRevision = payload?.fromRevision;

    try {
        const output = await ctx.host.ui.withProgress(t('Absorbing changes...'), () =>
            ctx.repo.jj.absorb({ paths, fromRevision }),
        );
        await ctx.repo.refresh({ reason: 'after absorb' });
        const summary = formatAbsorbSummary(output);
        void ctx.host.ui.showInformation(summary);
    } catch (e: unknown) {
        await showJjError(ctx.host.ui, e, t('Absorb failed'), ctx.repo.jj, ctx.log);
    }
}
