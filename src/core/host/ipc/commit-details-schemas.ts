/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';
import { CodeForgeChangeInfoSchema, JjBookmarkSchema, JjStatusEntrySchema } from '../../jj-schemas';

const RemoteFileActionPayloadSchema = z.object({
    changeId: z.string(),
    path: z.string(),
    status: z.string().optional(),
});

const FilePathPayloadSchema = z.object({
    path: z.string(),
});

export const CommitDetailsToHostMessageSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('webviewLoaded') }),
    z.object({
        type: z.literal('descriptionChanged'),
        payload: z.object({
            description: z.string(),
            selectionStart: z.number().optional(),
            selectionEnd: z.number().optional(),
        }),
    }),
    z.object({
        type: z.literal('saveDescription'),
        payload: z.object({
            changeId: z.string(),
            description: z.string(),
        }),
    }),
    z.object({
        type: z.literal('openDiff'),
        payload: z.object({
            file: JjStatusEntrySchema,
            changeId: z.string(),
            isImmutable: z.boolean().optional(),
            openBeside: z.boolean().optional(),
        }),
    }),
    z.object({
        type: z.literal('openMultiDiff'),
        payload: z.object({
            changeId: z.string(),
        }),
    }),
    z.object({
        type: z.literal('openCompareWithUploaded'),
        payload: z.object({
            changeId: z.string(),
        }),
    }),
    z.object({
        type: z.literal('splitFiles'),
        payload: z.object({
            changeId: z.string(),
            paths: z.array(z.string()).min(1),
            placement: z.enum(['before', 'after']),
        }),
    }),
    z.object({
        type: z.literal('openFileOnRemote'),
        payload: RemoteFileActionPayloadSchema,
    }),
    z.object({
        type: z.literal('copyRemoteFileUrl'),
        payload: RemoteFileActionPayloadSchema,
    }),
    z.object({
        type: z.literal('openFileInWorkingCopy'),
        payload: FilePathPayloadSchema,
    }),
    z.object({
        type: z.literal('copyFilePath'),
        payload: FilePathPayloadSchema,
    }),
    z.object({
        type: z.literal('copyRelativeFilePath'),
        payload: FilePathPayloadSchema,
    }),
    z.object({ type: z.literal('closePanel') }),
]);
export type CommitDetailsToHostMessage = z.infer<typeof CommitDetailsToHostMessageSchema>;

export const CommitDetailsPayloadSchema = z.object({
    changeId: z.string().optional(),
    changeIdShortest: z.string().optional(),
    isDivergent: z.boolean().optional(),
    changeIdOffset: z.number().optional(),
    commitId: z.string().optional(),
    description: z.string().optional(),
    /**
     * Unsaved description text, present only while it differs from
     * `description`. Lets a (re)mounted view pick up an in-progress edit
     * that the controller still holds.
     */
    unsavedDraft: z.string().optional(),
    files: z.array(JjStatusEntrySchema).optional(),
    isImmutable: z.boolean().optional(),
    isEmpty: z.boolean().optional(),
    isConflict: z.boolean().optional(),
    author: z
        .object({
            name: z.string(),
            email: z.string(),
            timestamp: z.string(),
        })
        .optional(),
    committer: z
        .object({
            name: z.string(),
            email: z.string(),
            timestamp: z.string(),
        })
        .optional(),
    bookmarks: z.array(JjBookmarkSchema).optional(),
    tags: z.array(z.string()).optional(),
    titleWidthRuler: z.number().optional(),
    bodyWidthRuler: z.number().optional(),
    minChangeIdLength: z.number().optional(),
    theme: z.string().optional(),
    formatDescriptionOnSave: z.boolean().optional(),
    isLoadingFiles: z.boolean().optional(),
    codeForgeChange: CodeForgeChangeInfoSchema.optional(),
    codeForgeNeedsUpload: z.boolean().optional(),
    descriptionModifiedFromRemote: z.boolean().optional(),
    unuploadedFilePaths: z.array(z.string()).optional(),
});
export type CommitDetailsPayload = z.infer<typeof CommitDetailsPayloadSchema>;

export const CommitDetailsHostToWebviewMessageSchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('update'),
        payload: CommitDetailsPayloadSchema,
    }),
    z.object({
        type: z.literal('saveComplete'),
        payload: z.object({
            description: z.string(),
            savedDraft: z.string().optional(),
        }),
    }),
    z.object({
        type: z.literal('saveFailed'),
    }),
    z.object({
        type: z.literal('updateDescription'),
        payload: z.object({
            description: z.string(),
            selectionStart: z.number().optional(),
            selectionEnd: z.number().optional(),
        }),
    }),
]);
export type CommitDetailsHostToWebviewMessage = z.infer<typeof CommitDetailsHostToWebviewMessageSchema>;
