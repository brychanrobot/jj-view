<!--
  Copyright 2026 Google LLC
  SPDX-License-Identifier: Apache-2.0
-->
<script lang="ts">
import {
    type CommitDetailsHostToWebviewMessage,
    CommitDetailsHostToWebviewMessageSchema,
    type CommitDetailsPayload,
    CommitDetailsPayloadSchema,
    type CommitDetailsToHostMessage,
    CommitDetailsToHostMessageSchema,
} from '../../host/ipc/commit-details-schemas';
import { t } from '../../l10n';
import { isMacBrowser } from '../common/utils/platform-utils';
import { useRpcReceiver, useRpcSender } from '../transport/bridge.svelte';
import CommitDetails from './CommitDetails.svelte';

interface Props {
    initialCommit?: CommitDetailsPayload;
}

let { initialCommit }: Props = $props();

function getInitialCommit(): CommitDetailsPayload | null {
    if (typeof document === 'undefined') {
        return null;
    }
    const scriptEl = document.getElementById('__INITIAL_STATE__');
    if (!scriptEl?.textContent) {
        return null;
    }
    try {
        const raw: unknown = JSON.parse(scriptEl.textContent);
        const parsed = CommitDetailsPayloadSchema.safeParse(raw);
        if (parsed.success) {
            return parsed.data;
        }
    } catch {
        // Fallback to null on parse failure
    }
    return null;
}

let detailsCommit = $state<CommitDetailsPayload | null>(initialCommit ?? getInitialCommit());

$effect(() => {
    if (initialCommit) {
        detailsCommit = initialCommit;
    }
});
const sender = useRpcSender<CommitDetailsToHostMessage>(CommitDetailsToHostMessageSchema);

useRpcReceiver<CommitDetailsHostToWebviewMessage>(CommitDetailsHostToWebviewMessageSchema, {
    update: (payload) => {
        detailsCommit = payload;
    },
    saveComplete: ({ description }) => {
        if (detailsCommit) {
            detailsCommit = { ...detailsCommit, description };
        }
    },
    saveFailed: () => {},
    updateDescription: () => {},
});

$effect(() => {
    void sender.webviewLoaded();
});

$effect(() => {
    if (typeof window === 'undefined') {
        return;
    }
    const handleCaptureKeydown = (e: KeyboardEvent): void => {
        if (e.defaultPrevented || e.isComposing) {
            return;
        }
        if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) {
            return;
        }
        if (e.key.toLowerCase() !== 'w') {
            return;
        }
        if (!isMacBrowser()) {
            return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat) {
            return;
        }
        void sender.closePanel();
    };
    window.addEventListener('keydown', handleCaptureKeydown, { capture: true });
    return () => {
        window.removeEventListener('keydown', handleCaptureKeydown, { capture: true });
    };
});
</script>

{#if !detailsCommit}
    <div class="loading-state">
        {t('Loading commit details...')}
    </div>
{:else}
    <CommitDetails
        changeId={detailsCommit.changeId || ''}
        changeIdShortest={detailsCommit.changeIdShortest}
        isDivergent={detailsCommit.isDivergent}
        changeIdOffset={detailsCommit.changeIdOffset}
        commitId={detailsCommit.commitId || ''}
        description={detailsCommit.description || ''}
        unsavedDraft={detailsCommit.unsavedDraft}
        files={detailsCommit.files || []}
        isLoadingFiles={detailsCommit.isLoadingFiles ?? false}
        isImmutable={detailsCommit.isImmutable || false}
        isEmpty={detailsCommit.isEmpty}
        isConflict={detailsCommit.isConflict}
        author={detailsCommit.author}
        committer={detailsCommit.committer}
        bookmarks={detailsCommit.bookmarks}
        tags={detailsCommit.tags}
        titleWidthRuler={detailsCommit.titleWidthRuler}
        bodyWidthRuler={detailsCommit.bodyWidthRuler}
        minChangeIdLength={detailsCommit.minChangeIdLength}
        codeForgeChange={detailsCommit.codeForgeChange}
        codeForgeNeedsUpload={detailsCommit.codeForgeNeedsUpload}
        descriptionModifiedFromRemote={detailsCommit.descriptionModifiedFromRemote}
        unuploadedFilePaths={detailsCommit.unuploadedFilePaths}
        onSave={(description) => {
            if (detailsCommit?.changeId) {
                void sender.saveDescription({ changeId: detailsCommit.changeId, description });
            }
        }}
        onOpenDiff={(file, isImmutable, openBeside) => {
            if (detailsCommit?.changeId) {
                void sender.openDiff({ changeId: detailsCommit.changeId, file, isImmutable, openBeside });
            }
        }}
        onOpenMultiDiff={() => {
            if (detailsCommit?.changeId) {
                void sender.openMultiDiff({ changeId: detailsCommit.changeId });
            }
        }}
        onCompareWithUploaded={() => {
            if (detailsCommit?.changeId) {
                void sender.openCompareWithUploaded({ changeId: detailsCommit.changeId });
            }
        }}
        onDescriptionChange={(description, selectionStart, selectionEnd) => {
            void sender.descriptionChanged({ description, selectionStart, selectionEnd });
        }}
        onSplitFiles={(paths, placement) => {
            if (detailsCommit?.changeId && paths.length > 0) {
                void sender.splitFiles({ changeId: detailsCommit.changeId, paths, placement });
            }
        }}
        onOpenFileOnRemote={(file) => {
            if (detailsCommit?.changeId) {
                void sender.openFileOnRemote({
                    changeId: detailsCommit.changeId,
                    path: file.path,
                    status: file.status,
                });
            }
        }}
        onCopyRemoteFileUrl={(file) => {
            if (detailsCommit?.changeId) {
                void sender.copyRemoteFileUrl({
                    changeId: detailsCommit.changeId,
                    path: file.path,
                    status: file.status,
                });
            }
        }}
        onOpenFileInWorkingCopy={(file) => {
            void sender.openFileInWorkingCopy({ path: file.path });
        }}
        onCopyFilePath={(file) => {
            void sender.copyFilePath({ path: file.path });
        }}
        onCopyRelativeFilePath={(file) => {
            void sender.copyRelativeFilePath({ path: file.path });
        }}
    />
{/if}

<style>
    .loading-state {
        padding: 20px;
        color: var(--vscode-descriptionForeground);
    }
</style>

