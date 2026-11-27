/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { hydrate, mount } from 'svelte';
import { initWebviewL10n } from '../common/l10n-init';
import { initBridge } from '../transport/bridge.svelte';
import CommitDetailsApp from './CommitDetailsApp.svelte';

const rootElement = document.getElementById('root');
if (rootElement) {
    initWebviewL10n();
    initBridge();
    if (rootElement.hasChildNodes()) {
        hydrate(CommitDetailsApp, { target: rootElement });
    } else {
        mount(CommitDetailsApp, { target: rootElement });
    }
    // Signals that event listeners are attached; interactions before this point are not handled.
    rootElement.dataset.hydrated = 'true';
}
