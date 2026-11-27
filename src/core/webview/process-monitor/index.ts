/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { mount } from 'svelte';
import { initWebviewL10n } from '../common/l10n-init';
import { initBridge } from '../transport/bridge.svelte';
import ProcessMonitorApp from './ProcessMonitorApp.svelte';

const rootElement = document.getElementById('root');
if (rootElement) {
    initWebviewL10n();
    initBridge();
    mount(ProcessMonitorApp, { target: rootElement });
}
