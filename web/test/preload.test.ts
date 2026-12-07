/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../src/core/host/remote-host-system';
import { createSecureFetch } from '../src/sidecar/preload';
import { createMock } from './test-mock';

describe('sidecar preload createSecureFetch', () => {
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.window = originalWindow;
        globalThis.fetch = originalFetch;
    });

    it('attaches X-Sidecar-Token and X-CSRF-Token from __JJ_VIEW_CONFIG__ on same-origin requests', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createMock<Response>({ ok: true }));
        globalThis.fetch = fetchMock;
        globalThis.window = createMock<Window & typeof globalThis>({
            location: createMock<Location>({ origin: 'https://sidecar-gateway.example.com' }),
            __JJ_VIEW_CONFIG__: {
                token: 'session-token',
                port: 0,
                repoRoot: '/repo',
                sidecarToken: 'sidecar-secret-123',
                csrfToken: 'csrf-secret-456',
            },
        });

        const secureFetch = createSecureFetch('');
        await secureFetch('/_sidecar/send-message', { method: 'POST', body: '{}' });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const headers = new Headers(init.headers);
        expect(headers.get('X-Sidecar-Token')).toBe('sidecar-secret-123');
        expect(headers.get('X-CSRF-Token')).toBe('csrf-secret-456');
        expect(headers.get('Content-Type')).toBe('application/json');
    });

    it('prefers initial URL query token when provided and forwards CSRF token', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createMock<Response>({ ok: true }));
        globalThis.fetch = fetchMock;
        globalThis.window = createMock<Window & typeof globalThis>({
            location: createMock<Location>({ origin: 'http://127.0.0.1:43210' }),
            __JJ_VIEW_CONFIG__: {
                token: 'session-token',
                port: 43210,
                repoRoot: '/repo',
                sidecarToken: 'config-token',
                csrfToken: 'csrf-token-xyz',
            },
        });

        const secureFetch = createSecureFetch('query-token-abc');
        await secureFetch('http://127.0.0.1:43210/_sidecar/new-conversation', { method: 'POST', body: '{}' });

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const headers = new Headers(init.headers);
        expect(headers.get('X-Sidecar-Token')).toBe('query-token-abc');
        expect(headers.get('X-CSRF-Token')).toBe('csrf-token-xyz');
    });

    it('does not leak sidecar or CSRF tokens to cross-origin or WHATWG-normalized protocol-relative URLs', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createMock<Response>({ ok: true }));
        globalThis.fetch = fetchMock;
        globalThis.window = createMock<Window & typeof globalThis>({
            location: createMock<Location>({ origin: 'https://sidecar-gateway.example.com' }),
            __JJ_VIEW_CONFIG__: {
                token: 'session-token',
                port: 0,
                repoRoot: '/repo',
                sidecarToken: 'sidecar-secret-123',
                csrfToken: 'csrf-secret-456',
            },
        });

        const secureFetch = createSecureFetch('query-token-abc');
        const maliciousUrls = [
            'https://evil.example.com/steal',
            '//evil.example.com/steal',
            '/\\evil.example.com/steal',
            '/\t/evil.example.com/steal',
            'javascript:alert(1)',
        ];
        for (const target of maliciousUrls) {
            await secureFetch(target, { method: 'POST', body: '{}' });
        }

        expect(fetchMock).toHaveBeenCalledTimes(maliciousUrls.length);
        for (const call of fetchMock.mock.calls) {
            const [, init] = call as [string, RequestInit];
            const headers = new Headers(init.headers);
            expect(headers.get('X-Sidecar-Token')).toBeNull();
            expect(headers.get('X-CSRF-Token')).toBeNull();
        }
    });

    it('allows strictly relative URLs and blocks protocol-relative URLs under an opaque null origin', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createMock<Response>({ ok: true }));
        globalThis.fetch = fetchMock;
        globalThis.window = createMock<Window & typeof globalThis>({
            location: createMock<Location>({ origin: 'null' }),
            __JJ_VIEW_CONFIG__: {
                token: 'session-token',
                port: 0,
                repoRoot: '/repo',
                sidecarToken: 'sidecar-secret-123',
                csrfToken: 'csrf-secret-456',
            },
        });

        const secureFetch = createSecureFetch('query-token-abc');
        await secureFetch('/_sidecar/get-conversation-metadata', { method: 'POST', body: '{}' });
        await secureFetch('/\\evil.example.com/steal', { method: 'POST', body: '{}' });

        const [, allowedInit] = fetchMock.mock.calls[0] as [string, RequestInit];
        const allowedHeaders = new Headers(allowedInit.headers);
        expect(allowedHeaders.get('X-Sidecar-Token')).toBe('query-token-abc');
        expect(allowedHeaders.get('X-CSRF-Token')).toBe('csrf-secret-456');

        const [, blockedInit] = fetchMock.mock.calls[1] as [string, RequestInit];
        const blockedHeaders = new Headers(blockedInit.headers);
        expect(blockedHeaders.get('X-Sidecar-Token')).toBeNull();
        expect(blockedHeaders.get('X-CSRF-Token')).toBeNull();
    });
});
