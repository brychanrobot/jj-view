/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { fnv1aHash } from '../../../src/core/uri-utils';

/**
 * Builds a collision-resistant `@pierre/diffs` cache key that incorporates both
 * content length and an FNV-1a content hash so equal-length edits re-render cleanly.
 */
export function buildDiffFileCacheKey(cleanName: string, side: 'orig' | 'mod', contents: string): string {
    return `${cleanName}:${side}:${contents.length}:${fnv1aHash(contents)}`;
}
