import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { getCanonicalWorkspaceRoot, getWorkspaceId, getEnabledProjects } from '../src/workspace/projects.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { CodeBridgeClient } from '../src/channel/client.js';
import { setWebSocketClientFactory, WebSocketClientAdapter } from '../src/channel/websocket-client.js';
import { encodeFrame } from '@codebridge/shared';

function signEnvelope(sessionId: string, tenantId: string | undefined, projects: any[], secret: string, nonce = crypto.randomUUID()) {
  const expiresAt = Date.now() + 60_000;
  const payload = `${sessionId}:${tenantId || ''}:${expiresAt}:${nonce}:${JSON.stringify(projects)}`;
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return { v: 1, sessionId, ...(tenantId ? { tenantId } : {}), projects, expiresAt, nonce, signature };
}

test('Phase 1: Stable workspace identity', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-p1-identity-'));
  const origFolders = vscode.workspace.workspaceFolders;
  const origFactoryReset = () => setWebSocketClientFactory(undefined);

  await t.test('Two same-name folders under different canonical roots receive distinct IDs', () => {
    const a = path.join(tmpRoot, 'a', 'shared-name');
    const b = path.join(tmpRoot, 'b', 'shared-name');
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(b, { recursive: true });
    try {
      (vscode.workspace as any).workspaceFolders = [
        { name: 'shared-name', uri: { fsPath: a } },
        { name: 'shared-name', uri: { fsPath: b } },
      ];
      const projects = getEnabledProjects();
      assert.strictEqual(projects.length, 2);
      assert.notStrictEqual(projects[0]!.id, projects[1]!.id);
      assert.notStrictEqual(getWorkspaceId(a), getWorkspaceId(b));
    } finally {
      (vscode.workspace as any).workspaceFolders = origFolders;
    }
  });

  await t.test('Reordering workspace folders does not change workspace IDs', () => {
    const a = path.join(tmpRoot, 'ord-a');
    const b = path.join(tmpRoot, 'ord-b');
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(b, { recursive: true });
    const idA = getWorkspaceId(a);
    const idB = getWorkspaceId(b);
    try {
      (vscode.workspace as any).workspaceFolders = [
        { name: 'A', uri: { fsPath: a } },
        { name: 'B', uri: { fsPath: b } },
      ];
      const first = getEnabledProjects().map(p => ({ name: p.name, id: p.id }));
      (vscode.workspace as any).workspaceFolders = [
        { name: 'B', uri: { fsPath: b } },
        { name: 'A', uri: { fsPath: a } },
      ];
      const second = getEnabledProjects().map(p => ({ name: p.name, id: p.id }));
      assert.strictEqual(first.find(p => p.name === 'A')!.id, second.find(p => p.name === 'A')!.id);
      assert.strictEqual(first.find(p => p.name === 'B')!.id, second.find(p => p.name === 'B')!.id);
      assert.strictEqual(first.find(p => p.name === 'A')!.id, idA);
      assert.strictEqual(first.find(p => p.name === 'B')!.id, idB);
    } finally {
      (vscode.workspace as any).workspaceFolders = origFolders;
    }
  });

  await t.test('Renaming a display label does not change the workspace ID', () => {
    const root = path.join(tmpRoot, 'rename-me');
    fs.mkdirSync(root, { recursive: true });
    try {
      (vscode.workspace as any).workspaceFolders = [{ name: 'old-name', uri: { fsPath: root } }];
      const id1 = getEnabledProjects()[0]!.id;
      (vscode.workspace as any).workspaceFolders = [{ name: 'new-name', uri: { fsPath: root } }];
      const id2 = getEnabledProjects()[0]!.id;
      assert.strictEqual(id1, id2);
    } finally {
      (vscode.workspace as any).workspaceFolders = origFolders;
    }
  });

  await t.test('Canonicalization handles case, separators and trailing separators', () => {
    const root = path.join(tmpRoot, 'case-root');
    fs.mkdirSync(root, { recursive: true });
    const canonical = getCanonicalWorkspaceRoot(root);
    const alt = getWorkspaceId(root + path.sep);
    assert.strictEqual(alt, getWorkspaceId(root));
    if (process.platform === 'win32') {
      assert.strictEqual(getCanonicalWorkspaceRoot(root.toUpperCase()), canonical);
    }
    assert.ok(!canonical.endsWith('/'));
  });

  await t.test('Symlink alias resolves to the same workspace ID where supported', () => {
    const real = path.join(tmpRoot, 'real-root');
    const link = path.join(tmpRoot, 'link-root');
    fs.mkdirSync(real, { recursive: true });
    let linked = true;
    try {
      fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      linked = false;
    }
    try {
      if (linked) {
        assert.strictEqual(getWorkspaceId(real), getWorkspaceId(link));
      }
    } finally {
      try { if (linked) fs.rmSync(link, { recursive: true, force: true }); } catch {}
    }
  });

  await t.test('ToolRegistry rejects unauthenticated, unknown, ambiguous and display-name-only resolution', async () => {
    const rootA = path.join(tmpRoot, 'reg-a');
    const rootB = path.join(tmpRoot, 'reg-b');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    const secret = 'phase1-registry-secret-123';
    const registry = new ToolRegistry();

    // No session binding -> fail closed.
    await assert.rejects(
      () => registry.execute('read_files', { project: getWorkspaceId(rootA), path: 'x' }, 'unauthenticated'),
      /not_allowed|not authenticated/i
    );

    const projects = [
      { id: getWorkspaceId(rootA), name: 'same-name', rootPath: rootA },
      { id: getWorkspaceId(rootB), name: 'same-name', rootPath: rootB },
    ];
    const env = signEnvelope('sess-1', 'tenant-1', projects, secret);
    registry.bindSession('sess-1', env, secret);

    // Display name is not an authorization identity and is ambiguous -> must fail closed.
    await assert.rejects(
      () => registry.execute('read_files', { project: 'same-name', path: 'x' }, 'sess-1'),
      /not_allowed/i
    );

    // Unknown workspace id -> fail closed.
    await assert.rejects(
      () => registry.execute('read_files', { project: 'ws-unknown', path: 'x' }, 'sess-1'),
      /not_allowed/i
    );

    // A workspace outside the envelope -> fail closed.
    await assert.rejects(
      () => registry.execute('read_files', { project: 'ws-outsider', path: 'x' }, 'sess-1'),
      /not_allowed/i
    );

    // Envelope replay is rejected.
    assert.throws(() => registry.bindSession('sess-1', env, secret), /replay/i);

    // Missing / insecure signing secret is rejected.
    assert.throws(() => registry.bindSession('sess-2', signEnvelope('sess-2', 'tenant-1', projects, 'dev-secret-key'), 'dev-secret-key'), /signing secret|insecure/i);
    assert.throws(() => registry.bindSession('sess-2', env), /signing secret|insecure/i);

    // Tampered signature is rejected.
    assert.throws(
      () => registry.bindSession('sess-3', { ...signEnvelope('sess-3', 'tenant-1', projects, secret), signature: '00'.repeat(32) }, secret),
      /signature/i
    );

    // Expired envelope is rejected.
    const expired = { ...signEnvelope('sess-4', 'tenant-1', projects, secret), expiresAt: Date.now() - 1000 };
    assert.throws(() => registry.bindSession('sess-4', expired, secret), /expired/i);
  });

  await t.test('Extension client does not silently rebind workspace identity on reconnect', async () => {
    const root = path.join(tmpRoot, 'reconnect-root');
    fs.mkdirSync(root, { recursive: true });
    const deviceKey = 'phase1-device-key-abc';
    const workspaceId = getWorkspaceId(root);

    const sockets: Array<{ adapter: WebSocketClientAdapter; handlers: { open?: () => void; message?: (d: string) => void; close?: () => void } }> = [];
    setWebSocketClientFactory(() => {
      const handlers: { open?: () => void; message?: (d: string) => void; close?: () => void; error?: (e: unknown) => void } = {};
      const adapter: WebSocketClientAdapter = {
        send() {},
        close() {},
        onOpen(cb) { handlers.open = cb; },
        onMessage(cb) { handlers.message = cb; },
        onClose(cb) { handlers.close = cb; },
        onError(cb) { handlers.error = cb; },
      };
      sockets.push({ adapter, handlers });
      return adapter;
    });

    (vscode.workspace as any).workspaceFolders = [{ name: 'reconnect-root', uri: { fsPath: root } }];
    const origGetConfig = vscode.workspace.getConfiguration;
    (vscode.workspace as any).getConfiguration = () => ({
      get: (key: string) => (key === 'deviceKey' ? deviceKey : key === 'relayUrl' ? 'ws://127.0.0.1:8787/connect' : undefined),
    });
    try {
      const registry = new ToolRegistry();
      const client = new CodeBridgeClient(registry);

      await client.connect();
      assert.ok(sockets.length >= 1);
      sockets[0]!.handlers.open?.();
      // Simulate relay welcome with a genuinely signed envelope for this workspace.
      const projects = [{ id: workspaceId, name: 'reconnect-root', rootPath: root }];
      const env = signEnvelope('sess-r1', 'tenant-1', projects, deviceKey);
      sockets[0]!.handlers.message?.(encodeFrame({
        type: 'welcome', v: 1, session: 'sess-r1', heartbeatMs: 25000, relayVersion: '1.0.0', projects, authEnvelope: env,
      } as any));
      assert.strictEqual(client.getStatus(), 'connected');
      assert.deepStrictEqual(client.getBoundWorkspaceIds(), [workspaceId]);

      // Disconnect and reconnect: relay now advertises a different workspace set.
      client.disconnect(true);
      await client.connect();
      const idx = sockets.length - 1;
      sockets[idx]!.handlers.open?.();
      const otherProjects = [{ id: 'ws-something-else', name: 'other', rootPath: '/tmp/other' }];
      const otherEnv = signEnvelope('sess-r2', 'tenant-1', otherProjects, deviceKey);
      sockets[idx]!.handlers.message?.(encodeFrame({
        type: 'welcome', v: 1, session: 'sess-r2', heartbeatMs: 25000, relayVersion: '1.0.0', projects: otherProjects, authEnvelope: otherEnv,
      } as any));
      // Client must refuse the silent rebind instead of connecting to a new workspace.
      assert.notStrictEqual(client.getStatus(), 'connected');
    } finally {
      origFactoryReset();
      (vscode.workspace as any).getConfiguration = origGetConfig;
      (vscode.workspace as any).workspaceFolders = origFolders;
    }
  });

  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});
