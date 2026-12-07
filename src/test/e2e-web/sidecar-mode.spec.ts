/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { ARTIFACT_DIR, expect, recordGifFlow, StandaloneServer, test, waitForScmReady } from './standalone-fixture';

test.describe('Antigravity UI Sidecar Mode & Adaptive Auxiliary Layout', () => {
    test('should adapt layout to Auxiliary Pane with mode switcher pills when viewport is narrow (< 500px)', async ({
        page,
        server,
        testRepo,
    }) => {
        // Set viewport size to 380px (typical IDE auxiliary pane width)
        await page.setViewportSize({ width: 380, height: 720 });

        testRepo.writeFile('welcome.txt', 'welcome to sidecar mode\n');
        testRepo.describe('initial sidecar commit');
        testRepo.new();

        await page.goto(server.serverUrl);
        await waitForScmReady(page);

        // Verify narrow switcher pill bar is visible
        const switcher = page.locator('[data-testid="narrow-switcher"]');
        await expect(switcher).toBeVisible();

        const pillChanges = page.locator('[data-testid="pill-changes"]');
        const pillLog = page.locator('[data-testid="pill-log"]');
        const pillDiff = page.locator('[data-testid="pill-diff"]');

        await expect(pillChanges).toBeVisible();
        await expect(pillLog).toBeVisible();
        await expect(pillDiff).toBeVisible();

        // By default, Changes is active
        await expect(pillChanges).toHaveClass(/active/);

        // Switch to Log
        await pillLog.click();
        await expect(pillLog).toHaveClass(/active/);
        await expect(pillChanges).not.toHaveClass(/active/);

        // Switch to Diff
        await pillDiff.click();
        await expect(pillDiff).toHaveClass(/active/);

        // Switch back to Changes
        await pillChanges.click();
        await expect(pillChanges).toHaveClass(/active/);

        // Capture screenshot of narrow auxiliary pane layout
        await page.screenshot({
            path: path.join(ARTIFACT_DIR, 'sidecar-aux-pane-narrow.png'),
        });
    });

    test('should auto-switch to Diff pill and force unified diff mode when opening a file in narrow layout', async ({
        page,
        server,
        testRepo,
    }) => {
        await page.setViewportSize({ width: 380, height: 720 });

        testRepo.writeFile('feature.txt', 'const mode = "standalone";\n');
        testRepo.describe('feature base');
        testRepo.new();

        testRepo.writeFile('feature.txt', 'const mode = "sidecar";\n');

        await page.goto(server.serverUrl);
        await waitForScmReady(page);

        const pillChanges = page.locator('[data-testid="pill-changes"]');
        const pillDiff = page.locator('[data-testid="pill-diff"]');
        await expect(pillChanges).toHaveClass(/active/);

        // Click modified file
        const item = page
            .locator('[data-testid="scm-group-working-copy"] [data-testid="scm-resource-item"]')
            .filter({ hasText: 'feature.txt' });
        await expect(item).toBeVisible();
        await item.click();

        // Should automatically switch to Diff pill
        await expect(pillDiff).toHaveClass(/active/);

        // Verify PierreDiffViewer is mounted
        const diffViewer = page.locator('[data-testid="pierre-diff-viewer"]');
        await expect(diffViewer).toBeVisible();

        // Unified button should be active due to narrow container (< 600px)
        const unifiedBtn = page.locator('button[data-style="unified"]');
        await expect(unifiedBtn).toBeVisible();
        await expect(unifiedBtn).toHaveClass(/active/);

        await page.screenshot({
            path: path.join(ARTIFACT_DIR, 'sidecar-diff-unified-auto.png'),
        });
    });

    test('should render agent draft button and populate commit message when sidecar is available', async ({
        page,
        server,
        testRepo,
    }) => {
        await page.setViewportSize({ width: 420, height: 720 });

        // Mock window.sidecar bridge
        await page.addInitScript(() => {
            Object.defineProperty(window, 'sidecar', {
                value: {
                    getWorkspaceUris: async () => [],
                    onWorkspaceChange: () => () => {},
                    agent: {
                        sendMessage: async () => ({
                            messageId: 'agent-msg-1',
                            status: 'delivered',
                            response: 'feat(sidecar): integrate Antigravity auxiliary pane support',
                        }),
                        startConversation: async () => ({ conversationId: 'c-1' }),
                        getConversationMetadata: async () => ({ conversationId: 'c-1' }),
                    },
                },
                writable: true,
                configurable: true,
            });
        });

        testRepo.writeFile('sidecar.ts', 'export const sidecar = true;\n');

        await page.goto(server.serverUrl);
        await waitForScmReady(page);

        // Check agent draft sparkle button is rendered
        const agentButton = page.locator('[data-testid="agent-draft-button"]');
        await expect(agentButton).toBeVisible();

        // Record animated GIF flow of clicking sparkle button and populating description
        await recordGifFlow(
            page,
            async (captureFrame) => {
                await captureFrame();
                await agentButton.click();
                await captureFrame();
                const textarea = page.locator('[data-testid="scm-input-textarea"]');
                await expect(textarea).toHaveValue('feat(sidecar): integrate Antigravity auxiliary pane support');
                await captureFrame();
            },
            {
                outputPath: path.join(ARTIFACT_DIR, 'sidecar-agent-draft-flow.gif'),
                framerate: 1.5,
            },
        );

        const textarea = page.locator('[data-testid="scm-input-textarea"]');
        await expect(textarea).toHaveValue('feat(sidecar): integrate Antigravity auxiliary pane support');

        await page.screenshot({
            path: path.join(ARTIFACT_DIR, 'sidecar-agent-drafted-message.png'),
        });
    });

    test('should open Add Selection to Chat prompt on Ctrl+L in diff viewer and send context to sidecar agent', async ({
        page,
        server,
        testRepo,
    }) => {
        await page.setViewportSize({ width: 1100, height: 760 });

        await page.addInitScript(() => {
            const sentMessages: string[] = [];
            Object.defineProperty(window, '__sentSidecarMessages', {
                value: sentMessages,
                writable: true,
                configurable: true,
            });
            Object.defineProperty(window, 'sidecar', {
                value: {
                    getWorkspaceUris: async () => [],
                    onWorkspaceChange: () => () => {},
                    agent: {
                        sendMessage: async (message: string) => {
                            sentMessages.push(message);
                            return {
                                messageId: 'agent-msg-ctx-1',
                                status: 'delivered',
                            };
                        },
                        startConversation: async () => ({ conversationId: 'c-1' }),
                        getConversationMetadata: async () => ({ conversationId: 'c-1' }),
                    },
                },
                writable: true,
                configurable: true,
            });
        });

        testRepo.writeFile('calc.ts', 'export function add(a: number, b: number): number {\n    return a + b;\n}\n');
        testRepo.describe('initial calc');
        testRepo.new();
        testRepo.writeFile(
            'calc.ts',
            'export function add(a: number, b: number): number {\n    const sum = a + b;\n    return sum;\n}\n',
        );

        await page.goto(server.serverUrl);
        await waitForScmReady(page);

        const item = page
            .locator('[data-testid="scm-group-working-copy"] [data-testid="scm-resource-item"]')
            .filter({ hasText: 'calc.ts' });
        await expect(item).toBeVisible();
        await item.click();

        const diffViewer = page.locator('[data-testid="pierre-diff-viewer"]');
        await expect(diffViewer).toBeVisible();

        // Click a line number in the additions gutter inside Pierre's shadow DOM
        const gutterLineNumber = diffViewer.locator('[data-additions] [data-column-number="2"]').first();
        await expect(gutterLineNumber).toBeVisible();
        await gutterLineNumber.click();

        // Press Ctrl+L to trigger Add Selection to Chat
        await page.keyboard.press('Control+l');

        const quickInput = page.locator('[data-testid="quick-input-widget"]');
        await expect(quickInput).toBeVisible();
        await expect(page.locator('[data-testid="quick-input-context-badge"]')).toContainText('calc.ts:2');
        await expect(page.locator('[data-testid="quick-input-context-snippet"]')).toContainText('const sum = a + b;');

        const input = page.locator('[data-testid="quick-input-text-input"]');
        await input.fill('Explain why sum was extracted');
        await input.press('Enter');

        await expect(quickInput).toBeHidden();
        await expect(page.locator('[data-testid="notification-toast"][data-severity="info"]')).toContainText(
            'Sent calc.ts:2 to chat.',
        );
        await expect(page.locator('[data-testid="notification-toast"][data-severity="error"]')).toHaveCount(0);

        const sentMessages = await page.evaluate(() => {
            const win = window as Window & { __sentSidecarMessages?: string[] };
            return win.__sentSidecarMessages ?? [];
        });
        expect(sentMessages).toHaveLength(1);
        expect(sentMessages[0]).toContain('Context from `calc.ts:2`');
        expect(sentMessages[0]).toContain('const sum = a + b;');
        expect(sentMessages[0]).toContain('Explain why sum was extracted');
    });

    test('should work inside cross-origin host iframe via sidecar reverse proxy while blocking unauthenticated, cross-origin, and null-origin requests', async ({
        page,
        request,
        testRepo,
    }) => {
        const sidecarToken = 'e2e-sidecar-ui-token-abc123';
        const csrfToken = 'e2e-sidecar-csrf-token-xyz789';
        testRepo.writeFile('proxied.txt', 'hello through sidecar gateway\n');

        const sidecarServer = new StandaloneServer(testRepo, {
            env: {
                ANTIGRAVITY_SIDECAR_UI_TOKEN: sidecarToken,
                ANTIGRAVITY_CSRF_TOKEN: csrfToken,
            },
        });

        // Reverse proxy modeling a sidecar gateway: preserves external Host,
        // strips Cookie, and injects X-Sidecar-Token on HTTP + WebSocket upgrades.
        const gatewaySockets = new Set<Duplex>();
        const gateway = http.createServer((clientReq, clientRes) => {
            const headers: http.OutgoingHttpHeaders = { ...clientReq.headers };
            delete headers.cookie;
            headers['x-sidecar-token'] = sidecarToken;

            const proxyReq = http.request(
                {
                    hostname: '127.0.0.1',
                    port: sidecarServer.port,
                    path: clientReq.url,
                    method: clientReq.method,
                    headers,
                },
                (proxyRes) => {
                    clientRes.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
                    proxyRes.pipe(clientRes);
                },
            );
            proxyReq.on('error', () => {
                if (!clientRes.headersSent) {
                    clientRes.writeHead(502);
                }
                clientRes.end();
            });
            clientReq.pipe(proxyReq);
        });

        gateway.on('upgrade', (clientReq, clientSocket, head) => {
            const upstreamSocket = net.connect(sidecarServer.port, '127.0.0.1', () => {
                const headerLines = [
                    `${clientReq.method ?? 'GET'} ${clientReq.url ?? '/'} HTTP/1.1`,
                    `Host: ${clientReq.headers.host ?? `127.0.0.1:${sidecarServer.port}`}`,
                    `X-Sidecar-Token: ${sidecarToken}`,
                ];
                for (const [k, v] of Object.entries(clientReq.headers)) {
                    const lower = k.toLowerCase();
                    if (lower === 'host' || lower === 'cookie' || lower === 'x-sidecar-token' || v === undefined) {
                        continue;
                    }
                    headerLines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
                }
                upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
                if (head.length > 0) {
                    upstreamSocket.write(head);
                }
                upstreamSocket.pipe(clientSocket);
                clientSocket.pipe(upstreamSocket);
            });
            gatewaySockets.add(upstreamSocket);
            gatewaySockets.add(clientSocket);
            const cleanup = () => {
                gatewaySockets.delete(upstreamSocket);
                gatewaySockets.delete(clientSocket);
                upstreamSocket.destroy();
                clientSocket.destroy();
            };
            upstreamSocket.on('error', cleanup);
            clientSocket.on('error', cleanup);
            upstreamSocket.on('close', cleanup);
            clientSocket.on('close', cleanup);
        });

        // Cross-origin parent host page embedding the sidecar in an iframe.
        let gatewayPort = 0;
        const repoFileUrlJson = JSON.stringify(pathToFileURL(testRepo.path).href);
        const parentHost = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><html><body style="margin:0">
                <iframe id="sidecar-frame" src="http://127.0.0.1:${gatewayPort}/" style="width:100vw;height:100vh;border:0"></iframe>
                <script>
                    const frame = document.getElementById('sidecar-frame');
                    frame.addEventListener('load', () => {
                        frame.contentWindow.postMessage({
                            type: 'workspace-change',
                            payload: { workspaceUris: [${repoFileUrlJson}] }
                        }, '*');
                    });
                </script>
            </body></html>`);
        });

        try {
            await sidecarServer.start();
            await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
            const gwAddr = gateway.address();
            if (!gwAddr || typeof gwAddr === 'string') {
                throw new Error('Failed to bind gateway port');
            }
            gatewayPort = gwAddr.port;

            await new Promise<void>((resolve) => parentHost.listen(0, '127.0.0.1', resolve));
            const parentAddr = parentHost.address();
            if (!parentAddr || typeof parentAddr === 'string') {
                throw new Error('Failed to bind parent host port');
            }

            // 1. Positive proof: parent host embeds sidecar iframe via gateway (zero ?token= in URL).
            await page.setViewportSize({ width: 1100, height: 760 });
            await page.goto(`http://127.0.0.1:${parentAddr.port}/`);

            const frame = page.frameLocator('#sidecar-frame');
            await expect(frame.locator('[data-testid="scm-group-working-copy"]')).toBeVisible({ timeout: 15000 });
            await expect(
                frame.locator('[data-testid="scm-group-working-copy"] [data-testid="scm-resource-item"]').filter({
                    hasText: 'proxied.txt',
                }),
            ).toBeVisible();

            // Verify preload.js saw __JJ_VIEW_CONFIG__ (csrfToken + sidecarToken) and passes CSRF+Origin checks on /_sidecar/*.
            const sidecarHandle = page.frame({ url: new RegExp(`^http://127\\.0\\.0\\.1:${gatewayPort}/`) });
            if (!sidecarHandle) {
                throw new Error('Sidecar iframe was not found');
            }
            const sidecarCheck = await sidecarHandle.evaluate(async () => {
                const win = window as Window & {
                    readonly sidecar?: {
                        readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
                    };
                };
                if (!win.sidecar) {
                    throw new Error('window.sidecar was not initialized by preload.js');
                }
                const cfg = window.__JJ_VIEW_CONFIG__;
                const res = await win.sidecar.fetch('/_sidecar/get-conversation-metadata', {
                    method: 'POST',
                    body: JSON.stringify({}),
                });
                return {
                    csrfToken: cfg?.csrfToken,
                    hasSidecarToken: Boolean(cfg?.sidecarToken),
                    sidecarStatus: res.status,
                };
            });
            expect(sidecarCheck.csrfToken).toBe(csrfToken);
            expect(sidecarCheck.hasSidecarToken).toBe(true);
            // Auth, Origin, and CSRF checks must all pass (never 401 or 403).
            expect(sidecarCheck.sidecarStatus).not.toBe(401);
            expect(sidecarCheck.sidecarStatus).not.toBe(403);

            // 2. Negative proof: /_sidecar/* without X-CSRF-Token is rejected with 403.
            const missingCsrfRes = await request.post(`${sidecarServer.baseUrl}/_sidecar/get-conversation-metadata`, {
                headers: {
                    'Content-Type': 'application/json',
                    'X-Sidecar-Token': sidecarToken,
                },
                data: JSON.stringify({}),
            });
            expect(missingCsrfRes.status()).toBe(403);

            // 3. Negative proof: unauthenticated GET / on the daemon returns 401 and leaks zero tokens.
            const unauthIndex = await request.get(`${sidecarServer.baseUrl}/`);
            expect(unauthIndex.status()).toBe(401);
            expect(await unauthIndex.text()).not.toContain('__JJ_VIEW_CONFIG__');

            // 4. Negative proof: unauthenticated CSS asset returns 200 without rewriting font URLs with tokens.
            const unauthCss = await request.get(`${sidecarServer.baseUrl}/dist/codicons/codicon.css`);
            expect(unauthCss.status()).toBe(200);
            const unauthCssText = await unauthCss.text();
            expect(unauthCssText).toContain('@font-face');
            expect(unauthCssText).not.toContain('?token=');
            expect(unauthCssText).not.toContain(sidecarToken);

            // 5. Negative proof: cross-origin and Origin: null requests are rejected (403) with no CORS allow header.
            for (const maliciousOrigin of ['https://evil.example.com', 'null']) {
                const rpcRes = await request.post(`${sidecarServer.baseUrl}/api/rpc`, {
                    headers: {
                        'Content-Type': 'application/json',
                        Origin: maliciousOrigin,
                        'X-Sidecar-Token': sidecarToken,
                        'X-CSRF-Token': csrfToken,
                    },
                    data: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'system.info' }),
                });
                expect(rpcRes.status()).toBe(403);
                expect(rpcRes.headers()['access-control-allow-origin']).toBeUndefined();

                const indexRes = await request.get(`${sidecarServer.baseUrl}/`, {
                    headers: {
                        Origin: maliciousOrigin,
                        'X-Sidecar-Token': sidecarToken,
                    },
                });
                expect(indexRes.status()).toBe(403);
                expect(indexRes.headers()['access-control-allow-origin']).toBeUndefined();
            }
        } finally {
            for (const s of gatewaySockets) {
                s.destroy();
            }
            const closeTasks: Promise<void>[] = [];
            if (parentHost.listening) {
                closeTasks.push(new Promise<void>((resolve) => parentHost.close(() => resolve())));
                parentHost.closeAllConnections();
            }
            if (gateway.listening) {
                closeTasks.push(new Promise<void>((resolve) => gateway.close(() => resolve())));
                gateway.closeAllConnections();
            }
            await Promise.all(closeTasks);
            await sidecarServer.stop();
        }
    });
});
