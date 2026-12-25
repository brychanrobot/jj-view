/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HostPlatform } from './host/host-system';
import type { JjRepository } from './jj-repository';
import { isWindowsPlatform, pathBasename, pathDirname, pathJoin, toFsComparisonKey } from './path-utils';
import { fnv1aHash, type Uri } from './uri-utils';

function getDefaultTempDir(platform?: HostPlatform | string): string {
    if (typeof process !== 'undefined' && process.env) {
        if (isWindowsPlatform(platform)) {
            return (
                process.env.TEMP ||
                process.env.TMP ||
                process.env.TMPDIR ||
                (process.env.SystemRoot ? `${process.env.SystemRoot}\\temp` : '/tmp')
            );
        }
        return process.env.TMPDIR || process.env.TMP || process.env.TEMP || '/tmp';
    }
    return '/tmp';
}

export function getSquashStorageDir(workspaceRoot: string, tempDir?: string): string {
    const normRoot = toFsComparisonKey(workspaceRoot);
    const hash = fnv1aHash(normRoot);
    return pathJoin([tempDir ?? getDefaultTempDir(), `jj-view-squash-${hash}`]);
}

export interface FindRepositoryForSquashMsgOptions {
    tempDir?: string;
    platform?: HostPlatform | string;
}

export function findRepositoryForSquashMsgUri(
    uri: Pick<Uri, 'scheme' | 'fsPath'>,
    repositories: readonly JjRepository[],
    options?: FindRepositoryForSquashMsgOptions,
): JjRepository | undefined {
    const platform = options?.platform;
    if (uri.scheme !== 'file') {
        return undefined;
    }
    if (pathBasename(uri.fsPath, platform) !== 'SQUASH_MSG') {
        return undefined;
    }
    const msgDirKey = toFsComparisonKey(pathDirname(uri.fsPath, platform), platform);
    return repositories.find((repo) => {
        const effectiveTempDir = repo.jj?.system?.fs?.tempDir ?? options?.tempDir;
        const storageDir = getSquashStorageDir(repo.rootUri.fsPath, effectiveTempDir);
        return toFsComparisonKey(storageDir, platform) === msgDirKey;
    });
}
