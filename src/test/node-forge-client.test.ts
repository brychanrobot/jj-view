/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ForgeRpcMethod } from '../core/host/host-system';
import { NodeForgeClient } from '../core/host/node-host-system';

const FAKE_DAEMON_JS = `#!/usr/bin/env node
const readline = require('node:readline');
if (process.argv[2] !== 'serve') {
  console.error('expected serve subcommand');
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const timers = new Map();
const pid = process.pid;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === '$/cancelRequest') {
    const id = msg.params && msg.params.id;
    const t = timers.get(id);
    if (t) {
      clearTimeout(t);
      timers.delete(id);
    }
    return;
  }
  if (msg.method === 'detect') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { detected: true, pid, ws: msg.params.workspaceRoot }
    }) + '\\n');
    return;
  }
  if (msg.method === 'statuses') {
    if (msg.params.delayMs) {
      const t = setTimeout(() => {
        timers.delete(msg.id);
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tag: msg.params.tag, pid }
        }) + '\\n');
      }, msg.params.delayMs);
      timers.set(msg.id, t);
      return;
    }
    if (msg.params.fail) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'adapter failure' }
      }) + '\\n');
      return;
    }
    if (msg.params.crash) {
      console.error('simulated crash');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tag: msg.params.tag, pid }
    }) + '\\n');
  }
});
`;

function assertDetectPayload(value: unknown): { detected: boolean; pid: number; ws: string } {
    if (typeof value !== 'object' || value === null) {
        throw new Error('Expected object payload');
    }
    const rec = value as Record<string, unknown>;
    return {
        detected: Boolean(rec.detected),
        pid: Number(rec.pid),
        ws: String(rec.ws),
    };
}

function assertStatusPayload(value: unknown): { tag: string; pid: number } {
    if (typeof value !== 'object' || value === null) {
        throw new Error('Expected object payload');
    }
    const rec = value as Record<string, unknown>;
    return {
        tag: String(rec.tag),
        pid: Number(rec.pid),
    };
}

describe('NodeForgeClient', () => {
    let tempDir: string;
    let scriptPath: string;
    let client: NodeForgeClient;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jj-view-node-forge-'));
        scriptPath = path.join(tempDir, 'fake-forge-adapter.js');
        await fs.writeFile(scriptPath, FAKE_DAEMON_JS, { mode: 0o755 });
        client = new NodeForgeClient({ idleTimeoutMs: 5000 });
    });

    afterEach(async () => {
        await client.dispose();
        await fs.rm(tempDir, { recursive: true, force: true });
    });

    it('reuses a single warm daemon across sequential requests', async () => {
        const r1 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo/a' }));
        const r2 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo/b' }));

        expect(r1.detected).toBe(true);
        expect(r1.ws).toBe('/repo/a');
        expect(r2.ws).toBe('/repo/b');
        expect(r1.pid).toBe(r2.pid);
    });

    it('multiplexes concurrent requests and propagates adapter JSON-RPC errors', async () => {
        const [rawSlow, rawFast] = await Promise.all([
            client.request(scriptPath, 'statuses', { tag: 'slow', delayMs: 120 }),
            client.request(scriptPath, 'statuses', { tag: 'fast' }),
        ]);
        const slow = assertStatusPayload(rawSlow);
        const fast = assertStatusPayload(rawFast);

        expect(slow.tag).toBe('slow');
        expect(fast.tag).toBe('fast');
        expect(slow.pid).toBe(fast.pid);

        await expect(client.request(scriptPath, 'statuses', { fail: true })).rejects.toThrow('adapter failure');
    });

    it('auto-restarts after unexpected daemon crash', async () => {
        const r1 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));
        await expect(client.request(scriptPath, 'statuses', { crash: true })).rejects.toThrow(/simulated crash/);

        const r2 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));
        expect(r2.pid).not.toBe(r1.pid);
    });

    it('cancels in-flight request via AbortSignal without killing the daemon', async () => {
        const r1 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));
        const controller = new AbortController();
        const pending = client.request(
            scriptPath,
            'statuses',
            { tag: 'slow', delayMs: 5000 },
            { signal: controller.signal },
        );
        setTimeout(() => controller.abort(), 50);

        await expect(pending).rejects.toThrow('Operation aborted');

        const r2 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));
        expect(r2.pid).toBe(r1.pid);
    });

    it('enforces per-request timeout without killing the daemon', async () => {
        const r1 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));

        await expect(
            client.request(scriptPath, 'statuses', { tag: 'slow', delayMs: 5000 }, { timeout: 80 }),
        ).rejects.toThrow(/timed out/);

        const r2 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));
        expect(r2.pid).toBe(r1.pid);
    });

    it('recycles the daemon when the binary mtime changes while idle', async () => {
        const r1 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));
        const futureTime = new Date(Date.now() + 5000);
        await fs.utimes(scriptPath, futureTime, futureTime);

        const r2 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));
        expect(r2.pid).not.toBe(r1.pid);
    });

    it('shuts down idle daemon after idleTimeoutMs and spawns fresh daemon on next call', async () => {
        await client.dispose();
        client = new NodeForgeClient({ idleTimeoutMs: 150 });

        const r1 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));
        await new Promise((resolve) => setTimeout(resolve, 350));

        const r2 = assertDetectPayload(await client.request(scriptPath, 'detect', { workspaceRoot: '/repo' }));
        expect(r2.pid).not.toBe(r1.pid);
    });

    it('rejects disallowed methods, empty command, and calls after dispose', async () => {
        await expect(client.request(scriptPath, '$/cancelRequest' as ForgeRpcMethod, {})).rejects.toThrow(
            /not permitted/,
        );
        await expect(client.request('   ', 'detect', {})).rejects.toThrow(/must not be empty/);

        const pending = client.request(scriptPath, 'statuses', { tag: 'slow', delayMs: 5000 });
        const pendingRejection = expect(pending).rejects.toThrow(/shut down|exited/);
        await client.dispose();
        await pendingRejection;
        await expect(client.request(scriptPath, 'detect', {})).rejects.toThrow(/disposed/);
    });
});
