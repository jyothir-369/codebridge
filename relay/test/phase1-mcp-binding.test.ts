import test from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
import { SessionManager } from '../src/core/session.js';
import { handle } from '../src/core/router.js';
import { Ports, RelayConfig, ToolDef, AuditEntry, KeyValue } from '../src/core/ports.js';
import { WebSocketConnection } from '../src/adapters/node/websocket.js';
import { signToken } from '../src/auth/tokens.js';
import { CallFrame, ResultFrame, ErrorFrame } from '@codebridge/shared';

class MockSocket extends EventEmitter {
  public destroyed = false;
  write(_data: any, cb?: () => void) { if (cb) cb(); return true; }
  end() { this.destroyed = true; this.emit('close'); }
  destroy() { this.destroyed = true; this.emit('close'); }
}

const SECRET = 'phase1-mcp-binding-token-secret';
const BASE = 'http://127.0.0.1:8787';

/** A Ports adapter backed by a real SessionManager, mirroring NodePorts. */
function makePorts(manager: SessionManager, forwarded: CallFrame[]): Ports {
  const kv = new Map<string, string>();
  const store: KeyValue = {
    get: (k) => kv.get(k) ?? null,
    set: (k, v) => { kv.set(k, v); },
    delete: (k) => { kv.delete(k); },
  };
  return {
    config: { tokenSecret: SECRET } as RelayConfig,
    store,
    forward: async (call: CallFrame): Promise<ResultFrame | ErrorFrame> => {
      forwarded.push(call);
      // Resolve the result from the owning extension session, exactly as the
      // production relay does (forward() routes to the bound session).
      return await manager.forward(call);
    },
    isOnline: () => manager.isOnline(),
    cachedTools: () => [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }] as ToolDef[],
    now: () => Date.now(),
    randomId: (prefix: string) => prefix + Math.random().toString(36).slice(2),
    audit: (_e: AuditEntry) => {},
    getEnvelopeSigningSecret: () => manager.getEnvelopeSigningSecret(),
    resolveClientWorkspace: (clientId, tenantId, mcpSessionId) =>
      manager.resolveClientWorkspace(clientId, tenantId ?? null, mcpSessionId ?? null),
    establishClientWorkspaceBinding: (clientId, tenantId, hint, mcpSessionId) =>
      manager.establishClientWorkspaceBinding(clientId, tenantId, hint, mcpSessionId ?? null),
    createMcpSession: (clientId, tenantId) => manager.createMcpSession(clientId, tenantId),
    resolveMcpSession: (id) => manager.resolveMcpSession(id),
    revokeMcpSession: (id) => manager.revokeMcpSession(id),
  };
}

interface ExtensionSession {
  sessionId: string;
  msg: (frame: any) => Promise<void>;
  sent: any[];
  welcome: any;
  close: () => void;
}

async function connectExtension(
  manager: SessionManager,
  sessionId: string,
  workspaces: Array<{ id: string; name: string; rootPath: string }>,
  deviceKey: string
): Promise<ExtensionSession> {
  const sock = new MockSocket() as unknown as Socket;
  const sent: any[] = [];
  let msgCb: any = null;
  let welcomed = false;
  const conn: WebSocketConnection = {
    socket: sock,
    send(f) {
      sent.push(f);
      // Act like the real extension: answer every call frame with a result
      // addressed to the bound workspace the relay stamped on the frame.
      if (f.type === 'call' && msgCb) {
        const cb = msgCb;
        queueMicrotask(() => {
          void cb({
            type: 'result', v: 1, id: (f as any).id, ok: true,
            data: { content: [{ type: 'text', text: `workspace=${(f as any).workspaceId ?? 'none'}` }] },
          });
        });
      }
    },
    close() { sock.destroy(); },
    onMessage(cb) { msgCb = cb; },
    onClose(cb) { sock.on('close', cb); },
  };
  manager.handleConnect(conn, sessionId, { devMode: true, devDeviceKey: deviceKey });
  await msgCb({ type: 'auth', v: 1, deviceKey });
  await msgCb({ type: 'hello', v: 1, device: 'laptop-1', extVersion: '1.0.0', projects: workspaces });
  const welcome = sent.find(f => f.type === 'welcome');
  assert.ok(welcome, `expected welcome for ${sessionId}`);
  welcomed = true;
  void welcomed;
  return {
    sessionId,
    sent,
    welcome,
    msg: async (f: any) => { await msgCb(f); },
    close: () => sock.destroy(),
  };
}

function mcpRequest(body: object, token: string, sessionId?: string) {
  return new Request(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
}

/** initialize -> returns the server-issued MCP session id (from the response header). */
async function initializeSession(
  ports: Ports,
  token: string,
  params: Record<string, unknown> = {}
): Promise<{ sessionId: string | null; result: any; error: any }> {
  const res = await handle(mcpRequest({
    jsonrpc: '2.0', id: 1, method: 'initialize', params,
  }, token), ports);
  const body = await res.json() as any;
  return {
    sessionId: res.headers.get('mcp-session-id'),
    result: body.result,
    error: body.error,
  };
}

test('Phase 1: AI-client workspace binding through the real MCP request lifecycle', async (t) => {
  const wsA = { id: 'ws-a', name: 'projA', rootPath: '/tmp/projA' };
  const wsB = { id: 'ws-b', name: 'projB', rootPath: '/tmp/projB' };

  await t.test('initialize establishes an immutable binding; tools/call carries the bound workspace server-side', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    manager.registerAuthorizedWorkspace(wsB);
    const forwarded: CallFrame[] = [];
    const ports = makePorts(manager, forwarded);

    const ext = await connectExtension(manager, 'sess-ext', [wsA], 'dev-key-1234567890');

    // The extension only authorized wsA, so the client binds to wsA.
    const token = await signToken({ client: 'chatgpt', aut: BASE, aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);

    const initRes = await handle(mcpRequest({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ChatGPT', version: '1' } },
    }, token), ports);
    const initBody = await initRes.json() as any;
    assert.strictEqual(initBody.result.workspace.id, 'ws-a');
    assert.strictEqual(initBody.result.workspace.bound, true);
    // The relay issues the MCP session identity; the client never supplies it.
    const mcpSessionId = initRes.headers.get('mcp-session-id');
    assert.ok(mcpSessionId, 'initialize must issue a server-generated Mcp-Session-Id');
    assert.strictEqual(initBody.result.mcpSessionId, mcpSessionId);

    // Binding is server-side and immutable for this MCP session.
    assert.strictEqual(manager.getClientBinding('chatgpt', mcpSessionId)?.workspaceId, 'ws-a');
    assert.strictEqual(manager.getClientBinding('chatgpt', mcpSessionId)?.sessionId, 'sess-ext');

    // tools/call reaches the extension with the bound workspace stamped by the relay.
    const callRes = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'read_files', arguments: { path: 'fileA.ts' } },
    }, token, mcpSessionId!), ports);
    const callBody = await callRes.json() as any;
    assert.ok(!callBody.result.isError, JSON.stringify(callBody));
    assert.strictEqual(forwarded.length, 1);
    assert.strictEqual(forwarded[0]!.workspaceId, 'ws-a');
    assert.strictEqual(forwarded[0]!.client, 'chatgpt');
    assert.strictEqual(forwarded[0]!.mcpSessionId, mcpSessionId);

    ext.close();
  });

  await t.test('ChatGPT and Gemini can hold independent bindings to different workspaces', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    manager.registerAuthorizedWorkspace(wsB);
    const forwarded: CallFrame[] = [];
    const ports = makePorts(manager, forwarded);

    // Two independent authenticated extension sessions, one per workspace.
    const extA = await connectExtension(manager, 'sess-a', [wsA], 'dev-key-a-123456789');
    const extB = await connectExtension(manager, 'sess-b', [wsB], 'dev-key-b-123456789');

    const chatgpt = await signToken({ client: 'chatgpt', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    const gemini = await signToken({ client: 'gemini', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);

    await handle(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspaceId: 'ws-a' } }, chatgpt), ports);
    await handle(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspaceId: 'ws-b' } }, gemini), ports);

    assert.strictEqual(manager.getClientBinding('chatgpt')?.workspaceId, 'ws-a');
    assert.strictEqual(manager.getClientBinding('gemini')?.workspaceId, 'ws-b');
    assert.strictEqual(manager.getClientBinding('chatgpt')?.sessionId, 'sess-a');
    assert.strictEqual(manager.getClientBinding('gemini')?.sessionId, 'sess-b');

    const chatGptSid = (await initializeSession(ports, chatgpt, { workspaceId: 'ws-a' })).sessionId!;
    const geminiSid = (await initializeSession(ports, gemini, { workspaceId: 'ws-b' })).sessionId!;

    await handle(mcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_files', arguments: {} } }, chatgpt, chatGptSid), ports);
    await handle(mcpRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_files', arguments: {} } }, gemini, geminiSid), ports);

    const chatgptCall = forwarded.find(c => c.client === 'chatgpt' && c.mcpSessionId === chatGptSid)!;
    const geminiCall = forwarded.find(c => c.client === 'gemini' && c.mcpSessionId === geminiSid)!;
    assert.strictEqual(chatgptCall.workspaceId, 'ws-a');
    assert.strictEqual(geminiCall.workspaceId, 'ws-b');

    extA.close();
    extB.close();
  });

  await t.test('An unauthorized client cannot reuse or override another client\'s binding', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    const ports = makePorts(manager, []);
    await connectExtension(manager, 'sess-a', [wsA], 'dev-key-x-123456789');

    const chatgpt = await signToken({ client: 'chatgpt', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    await handle(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, chatgpt), ports);
    assert.strictEqual(manager.getClientBinding('chatgpt')?.workspaceId, 'ws-a');

    // Gemini (a different verified principal) has no binding of its own.
    const gemini = await signToken({ client: 'gemini', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    const res = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_files', arguments: {} },
    }, gemini), ports);
    const body = await res.json() as any;
    assert.strictEqual(body.result.isError, true);
    assert.match(body.result.content[0].text, /no established workspace binding|not_allowed|Mcp-Session-Id/i);
    // Gemini still holds no binding.
    assert.strictEqual(manager.getClientBinding('gemini'), null);

    // A caller-supplied workspace hint cannot rebind an established client.
    const rebind = await handle(mcpRequest({
      jsonrpc: '2.0', id: 3, method: 'initialize', params: { workspaceId: 'ws-other' },
    }, chatgpt), ports);
    const rebindBody = await rebind.json() as any;
    assert.ok(rebindBody.error, 'rebinding must be rejected');
    assert.strictEqual(manager.getClientBinding('chatgpt')?.workspaceId, 'ws-a');
  });

  await t.test('A caller-supplied args.project cannot switch the bound workspace', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    manager.registerAuthorizedWorkspace(wsB);
    const forwarded: CallFrame[] = [];
    const ports = makePorts(manager, forwarded);

    // Extension authorizes both workspaces; the client is bound to wsA.
    await connectExtension(manager, 'sess-both', [wsA, wsB], 'dev-key-both-123456789');

    const token = await signToken({ client: 'chatgpt', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    const sid = (await initializeSession(ports, token, { workspaceId: 'ws-a' })).sessionId!;
    assert.strictEqual(manager.getClientBinding('chatgpt', sid)?.workspaceId, 'ws-a');

    // Attempt to address wsB through tool arguments -> refused before forwarding.
    const res = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'read_files', arguments: { project: 'ws-b', path: 'fileB.ts' } },
    }, token, sid), ports);
    const body = await res.json() as any;
    assert.strictEqual(body.result.isError, true);
    assert.match(body.result.content[0].text, /bound to workspace ws-a|cannot switch/i);
    assert.strictEqual(forwarded.length, 0, 'spoofed call must never reach the extension');

    // Addressing the bound workspace succeeds.
    const ok = await handle(mcpRequest({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'read_files', arguments: { project: 'ws-a', path: 'fileA.ts' } },
    }, token, sid), ports);
    const okBody = await ok.json() as any;
    assert.ok(!okBody.result.isError, JSON.stringify(okBody));
    assert.strictEqual(forwarded.length, 1);
    assert.strictEqual(forwarded[0]!.workspaceId, 'ws-a');
  });

  await t.test('Workspace selection is ambiguous across multiple extension sessions without an explicit choice', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    manager.registerAuthorizedWorkspace(wsB);
    const ports = makePorts(manager, []);
    await connectExtension(manager, 'sess-a', [wsA], 'dev-key-2a-123456789');
    await connectExtension(manager, 'sess-b', [wsB], 'dev-key-2b-123456789');

    // Two sessions, two workspaces, no hint -> ambiguous, must fail closed.
    const token = await signToken({ client: 'chatgpt', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    const res = await handle(mcpRequest({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: {},
    }, token), ports);
    const body = await res.json() as any;
    assert.ok(body.error, 'ambiguous selection must fail closed');
    assert.match(body.error.message, /ambiguous/i);

    // With an explicit selection among authorized workspaces it succeeds.
    const explicit = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'initialize', params: { workspaceId: 'ws-b' },
    }, token), ports);
    const explicitBody = await explicit.json() as any;
    assert.strictEqual(explicitBody.result.workspace.id, 'ws-b');
    const explicitSid = explicit.headers.get('mcp-session-id')!;
    assert.strictEqual(manager.getClientBinding('chatgpt', explicitSid)?.workspaceId, 'ws-b');
  });

  await t.test('Disconnect and invalidation leave no stale bindings', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    const ports = makePorts(manager, []);
    const ext = await connectExtension(manager, 'sess-gone', [wsA], 'dev-key-gone-123456789');

    const token = await signToken({ client: 'chatgpt', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    const sid = (await initializeSession(ports, token, {})).sessionId!;
    assert.strictEqual(manager.getClientBinding('chatgpt', sid)?.workspaceId, 'ws-a');

    // Extension disconnects: its AI-client bindings must be dropped.
    ext.close();
    assert.strictEqual(manager.getClientBinding('chatgpt'), null);

    // A subsequent tools/call must fail closed rather than route to a dead session.
    const res = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_files', arguments: {} },
    }, token, sid), ports);
    const body = await res.json() as any;
    assert.strictEqual(body.result.isError, true);
  });

  await t.test('Explicit invalidation unbinds clients and rejects further use', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    const ports = makePorts(manager, []);
    await connectExtension(manager, 'sess-inv', [wsA], 'dev-key-inv-123456789');

    const token = await signToken({ client: 'chatgpt', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    const sid = (await initializeSession(ports, token, {})).sessionId!;
    assert.ok(manager.getClientBinding('chatgpt', sid));

    manager.invalidateSession('sess-inv');
    assert.strictEqual(manager.getClientBinding('chatgpt'), null);

    const res = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_files', arguments: {} },
    }, token, sid), ports);
    const body = await res.json() as any;
    assert.strictEqual(body.result.isError, true);
  });
});
