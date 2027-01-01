import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { getWorkspaceId } from '../src/workspace/projects.js';
import { saveApprovalConfig } from '../src/tools/approval.js';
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

const SECRET = 'phase1-enforcement-secret-123456';

test('Phase 1: Bound workspace is enforced during tool execution', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-p1-enforce-'));
  const rootA = path.join(tmpRoot, 'ws-a');
  const rootB = path.join(tmpRoot, 'ws-b');
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  fs.writeFileSync(path.join(rootA, 'fileA.ts'), 'export const a = 1;');
  fs.writeFileSync(path.join(rootB, 'fileB.ts'), 'export const b = 2;');
  fs.mkdirSync(path.join(rootA, '.codebridge'), { recursive: true });
  fs.mkdirSync(path.join(rootB, '.codebridge'), { recursive: true });

  const idA = getWorkspaceId(rootA);
  const idB = getWorkspaceId(rootB);
  const projects = [
    { id: idA, name: 'A', rootPath: rootA },
    { id: idB, name: 'B', rootPath: rootB },
  ];

  await t.test('ToolRegistry.bindWorkspace is immutable and only accepts authorized workspaces', () => {
    const registry = new ToolRegistry();
    const env = signEnvelope('sess-bind', 'tenant-1', projects, SECRET);
    registry.bindSession('sess-bind', env, SECRET);

    // Unauthorized workspace -> rejected.
    assert.throws(() => registry.bindWorkspace('sess-bind', 'ws-unknown'), /not_allowed/i);

    registry.bindWorkspace('sess-bind', idA);
    assert.strictEqual(registry.getBoundWorkspace('sess-bind'), idA);

    // Rebinding to another authorized workspace -> refused (immutability).
    assert.throws(() => registry.bindWorkspace('sess-bind', idB), /immutable/i);
    assert.strictEqual(registry.getBoundWorkspace('sess-bind'), idA);
  });

  await t.test('Changing args.project after binding cannot reach another workspace', async () => {
    const registry = new ToolRegistry();
    const env = signEnvelope('sess-spoof', 'tenant-1', projects, SECRET);
    registry.bindSession('sess-spoof', env, SECRET);
    registry.bindWorkspace('sess-spoof', idA);

    // Spoof attempt: bound to A, argument names B -> refused.
    await assert.rejects(
      () => registry.execute('read_files', { project: idB, path: 'fileB.ts' }, 'sess-spoof'),
      /bound to workspace|not_allowed|cannot switch/i
    );

    // Spoof attempt using B's canonical root -> also refused.
    await assert.rejects(
      () => registry.execute('read_files', { project: rootB, path: 'fileB.ts' }, 'sess-spoof'),
      /bound to workspace|not_allowed|cannot switch/i
    );

    // The bound workspace still works, with or without the argument.
    const viaArg = await registry.execute('read_files', { project: idA, path: 'fileA.ts' }, 'sess-spoof') as any;
    assert.ok(viaArg.content[0].text.includes('export const a = 1;'));
    const viaDefault = await registry.execute('read_files', { path: 'fileA.ts' }, 'sess-spoof') as any;
    assert.ok(viaDefault.content[0].text.includes('export const a = 1;'));
  });

  await t.test('Spoofed project argument is not forwarded to the handler', async () => {
    const registry = new ToolRegistry();
    const env = signEnvelope('sess-rewrite', 'tenant-1', projects, SECRET);
    registry.bindSession('sess-rewrite', env, SECRET);
    registry.bindWorkspace('sess-rewrite', idA);

    // A tool whose success depends on the project argument must see the bound id.
    saveApprovalConfig(rootA, {
      defaultRequiresApproval: false,
      autoApprove: ['probe_project'],
      denyByDefault: [],
      approvers: [],
      rules: [],
    } as any);
    let seen: Record<string, unknown> | null = null;
    registry.register({
      name: 'probe_project',
      description: 'test probe',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        seen = { ...args };
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await registry.execute('probe_project', { project: idA, extra: 1 }, 'sess-rewrite');
    assert.deepStrictEqual(seen, { project: idA, extra: 1 });
  });

  await t.test('A session without a binding still resolves explicitly among authorized workspaces', async () => {
    const registry = new ToolRegistry();
    const env = signEnvelope('sess-explicit', 'tenant-1', projects, SECRET);
    registry.bindSession('sess-explicit', env, SECRET);

    // Multiple workspaces require an explicit selector.
    await assert.rejects(
      () => registry.execute('read_files', { path: 'fileA.ts' }, 'sess-explicit'),
      /Multiple authorized workspaces/i
    );
    // Explicit selection works.
    const res = await registry.execute('read_files', { project: idB, path: 'fileB.ts' }, 'sess-explicit') as any;
    assert.ok(res.content[0].text.includes('export const b = 2;'));
  });

  await t.test('CodeBridgeClient.selectWorkspace binds the session and is immutable', async () => {
    const deviceKey = SECRET;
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

    const origFolders = (vscode.workspace as any).workspaceFolders;
    const origGetConfig = vscode.workspace.getConfiguration;
    (vscode.workspace as any).workspaceFolders = [
      { name: 'A', uri: { fsPath: rootA } },
      { name: 'B', uri: { fsPath: rootB } },
    ];
    (vscode.workspace as any).getConfiguration = () => ({
      get: (key: string) => (key === 'deviceKey' ? deviceKey : key === 'relayUrl' ? 'ws://127.0.0.1:8787/connect' : undefined),
    });

    try {
      const registry = new ToolRegistry();
      const client = new CodeBridgeClient(registry);
      await client.connect();
      sockets[0]!.handlers.open?.();
      const env = signEnvelope('sess-client', 'tenant-1', projects, deviceKey);
      sockets[0]!.handlers.message?.(encodeFrame({
        type: 'welcome', v: 1, session: 'sess-client', heartbeatMs: 25000, relayVersion: '1.0.0', projects, authEnvelope: env,
      } as any));
      assert.strictEqual(client.getStatus(), 'connected');

      // Selection is restricted to the bound set and then immutable.
      assert.throws(() => client.selectWorkspace('ws-unknown'), /not_allowed/i);
      client.selectWorkspace(idA);
      assert.strictEqual(registry.getBoundWorkspace('sess-client'), idA);
      assert.throws(() => client.selectWorkspace(idB), /immutable/i);
      assert.strictEqual(registry.getBoundWorkspace('sess-client'), idA);

      client.disconnect(true);
    } finally {
      setWebSocketClientFactory(undefined);
      (vscode.workspace as any).getConfiguration = origGetConfig;
      (vscode.workspace as any).workspaceFolders = origFolders;
    }
  });

  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});
