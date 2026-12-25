/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { buildHostHelperBinary, getHostHelperBinaryPath } from './build-helper-binaries.ts';

export function setup(): void {
    const binaryPath = getHostHelperBinaryPath();
    if (process.env.CI === 'true' && fs.existsSync(binaryPath)) {
        return;
    }
    buildHostHelperBinary();
}
