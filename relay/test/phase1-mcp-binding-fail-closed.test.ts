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

const SECRET = 'phase1-fail-closed-token-secret';
const BASE = 'http://127.0.0.1:8787';

const wsA = { id: 'ws-a', name: 'projA', rootPath: '/tmp/projA' };
const wsB = { id: 'ws-b', name: 'projB', rootPath: '/tmp/projB' };

/** Full, production-shaped Ports backed by a real SessionManager. */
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
      return await manager.forward(call);
    },
    isOnline: () => manager.isOnline(),
    cachedTools: () => [{ name: 'read_files', description: 'read', inputSchema: { type: 'object' } }] as ToolDef[],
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

/** A Ports adapter that simply does not implement the binding operations. */
function stripBindingOperations(ports: Ports, missing: string[]): Ports {
  const clone: Record<string, unknown> = { ...ports };
  for (const key of missing) delete clone[key];
  return clone as unknown as Ports;
}

async function connectExtension(
  manager: SessionManager,
  sessionId: string,
  workspaces: Array<{ id: string; name: string; rootPath: string }>,
  deviceKey: string
): Promise<{ close: () => void; sent: any[] }> {
  const sock = new MockSocket() as unknown as Socket;
  const sent: any[] = [];
  let msgCb: any = null;
  const conn: WebSocketConnection = {
    socket: sock,
    send(f) {
      sent.push(f);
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
  await msgCb({ type: 'hello', v: 1, device: 'laptop', extVersion: '1.0.0', projects: workspaces });
  assert.ok(sent.find(f => f.type === 'welcome'), `expected welcome for ${sessionId}`);
  return { close: () => sock.destroy(), sent };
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

/** initialize -> server-issued MCP session id (from the response header). */
async function initSession(
  ports: Ports,
  token: string,
  params: Record<string, unknown> = {}
): Promise<{ sessionId: string | null; result: any; error: any }> {
  const res = await handle(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params }, token), ports);
  const body = await res.json() as any;
  return { sessionId: res.headers.get('mcp-session-id'), result: body.result, error: body.error };
}

async function tokenFor(client: string, extra: Record<string, unknown> = {}): Promise<string> {
  return signToken(
    { client, aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600, ...extra },
    SECRET
  );
}

test('Phase 1 final review: MCP binding fails closed and is session-isolated', async (t) => {
  // -------------------------------------------------------------------------
  // 1. Missing binding infrastructure must fail closed.
  // -------------------------------------------------------------------------
  await t.test('Ports without binding methods: initialize and tools/call fail closed', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    const forwarded: CallFrame[] = [];
    const full = makePorts(manager, forwarded);
    await connectExtension(manager, 'sess-ext', [wsA], 'dev-key-fc-123456789');

    // Every binding operation is individually removed -> each port is a
    // configuration error and must never yield a "successful" session.
    const variants: Array<{ label: string; missing: string[] }> = [
      { label: 'no operations at all', missing: ['resolveClientWorkspace', 'establishClientWorkspaceBinding', 'createMcpSession', 'resolveMcpSession', 'revokeMcpSession'] },
      { label: 'no resolveClientWorkspace', missing: ['resolveClientWorkspace'] },
      { label: 'no establishClientWorkspaceBinding', missing: ['establishClientWorkspaceBinding'] },
      { label: 'no createMcpSession', missing: ['createMcpSession'] },
      { label: 'no resolveMcpSession', missing: ['resolveMcpSession'] },
    ];

    for (const { label, missing } of variants) {
      const ports = stripBindingOperations(full, missing);
      const token = await tokenFor('chatgpt');
      const init = await initSession(ports, token, { workspaceId: 'ws-a' });
      assert.ok(init.error, `${label}: initialize must fail closed, got ${JSON.stringify(init.result)}`);
      assert.match(String(init.error.message), /not_allowed|not configured|infrastructure/i, label);
      // No session identity is issued for a fail-closed initialize.
      assert.strictEqual(init.sessionId, null, `${label}: no Mcp-Session-Id may be issued`);

      // tools/call must also refuse before any forwarding.
      const callRes = await handle(mcpRequest({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'read_files', arguments: {} },
      }, token), ports);
      const callBody = await callRes.json() as any;
      assert.strictEqual(callBody.result.isError, true, `${label}: tools/call must error`);
      assert.match(callBody.result.content[0].text, /not_allowed|infrastructure|Mcp-Session-Id/i, label);
    }
    assert.strictEqual(forwarded.length, 0, 'no call may ever be forwarded without binding infrastructure');
  });

  await t.test('initialize cannot succeed as a bound session when the binding is not really established', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    const forwarded: CallFrame[] = [];
    const full = makePorts(manager, forwarded);

    // An adapter that implements the methods but silently returns no binding.
    const ports: Ports = {
      ...full,
      establishClientWorkspaceBinding: (() => null) as unknown as Ports['establishClientWorkspaceBinding'],
    };

    const token = await tokenFor('chatgpt');
    const init = await initSession(ports, token, {});
    assert.ok(init.error, 'initialize must not report success without a real binding');
    assert.match(String(init.error.message), /not_allowed|not established/i);
    assert.strictEqual(init.sessionId, null, 'no session identity may be issued without a binding');

    // Even with a valid extension online, the unbound path stays closed.
    await connectExtension(manager, 'sess-ext', [wsA], 'dev-key-nb-123456789');
    const init2 = await initSession(ports, token, {});
    assert.ok(init2.error);
    assert.strictEqual(forwarded.length, 0);
  });

  // -------------------------------------------------------------------------
  // 2. Tool calls require a bound workspace from a real MCP session.
  // -------------------------------------------------------------------------
  await t.test('tools/call without an issued Mcp-Session-Id is never forwarded', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    const forwarded: CallFrame[] = [];
    const ports = makePorts(manager, forwarded);
    await connectExtension(manager, 'sess-ext', [wsA], 'dev-key-nsid-123456789');

    const token = await tokenFor('chatgpt');
    // Initialized once (valid binding exists), but the call omits the header.
    const init = await initSession(ports, token, {});
    assert.ok(init.sessionId);

    const res = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'read_files', arguments: {} },
    }, token), ports);
    const body = await res.json() as any;
    assert.strictEqual(body.result.isError, true);
    assert.match(body.result.content[0].text, /Mcp-Session-Id|initialize first/i);
    assert.strictEqual(forwarded.length, 0, 'an unbound call must never reach the extension');
  });

  await t.test('forged or revoked Mcp-Session-Id is rejected and never forwarded', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    const forwarded: CallFrame[] = [];
    const ports = makePorts(manager, forwarded);
    await connectExtension(manager, 'sess-ext', [wsA], 'dev-key-forge-123456789');

    const token = await tokenFor('chatgpt');
    const init = await initSession(ports, token, {});
    const sid = init.sessionId!;
    assert.ok(sid);

    // Arbitrary caller-chosen id: not accepted.
    const forged = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'read_files', arguments: {} },
    }, token, 'mcp-attacker-chosen-id'), ports);
    const forgedBody = await forged.json() as any;
    assert.strictEqual(forgedBody.result.isError, true);
    assert.match(forgedBody.result.content[0].text, /Unknown, expired or revoked|not_allowed/i);

    // Revoked session: its binding is removed and further calls fail closed.
    manager.revokeMcpSession(sid);
    assert.strictEqual(manager.getClientBinding('chatgpt', sid), null);
    const revoked = await handle(mcpRequest({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'read_files', arguments: {} },
    }, token, sid), ports);
    const revokedBody = await revoked.json() as any;
    assert.strictEqual(revokedBody.result.isError, true);
    assert.strictEqual(forwarded.length, 0);
  });

  // -------------------------------------------------------------------------
  // 3. Same verified principal, independent MCP sessions: no crossover.
  // -------------------------------------------------------------------------
  await t.test('same verified principal in two MCP sessions cannot inherit each other\u2019s binding', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    manager.registerAuthorizedWorkspace(wsB);
    const forwarded: CallFrame[] = [];
    const ports = makePorts(manager, forwarded);
    await connectExtension(manager, 'sess-a', [wsA], 'dev-key-xa-123456789');
    await connectExtension(manager, 'sess-b', [wsB], 'dev-key-xb-123456789');

    // Same verified principal token for both sessions.
    const token = await tokenFor('chatgpt');

    const s1 = await initSession(ports, token, { workspaceId: 'ws-a' });
    const s2 = await initSession(ports, token, { workspaceId: 'ws-b' });
    assert.ok(s1.sessionId && s2.sessionId);
    assert.notStrictEqual(s1.sessionId, s2.sessionId, 'each initialize issues an independent session id');
    assert.strictEqual(s1.result.workspace.id, 'ws-a');
    assert.strictEqual(s2.result.workspace.id, 'ws-b');

    // Each session routes to its own workspace.
    const r1 = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_files', arguments: {} },
    }, token, s1.sessionId!), ports);
    const r2 = await handle(mcpRequest({
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_files', arguments: {} },
    }, token, s2.sessionId!), ports);
    assert.ok(!(await r1.json() as any).result.isError);
    assert.ok(!(await r2.json() as any).result.isError);

    const call1 = forwarded.find(c => c.mcpSessionId === s1.sessionId)!;
    const call2 = forwarded.find(c => c.mcpSessionId === s2.sessionId)!;
    assert.strictEqual(call1.workspaceId, 'ws-a');
    assert.strictEqual(call2.workspaceId, 'ws-b');

    // Session 1's id cannot be used to reach session 2's binding and vice versa.
    const cross = await handle(mcpRequest({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'read_files', arguments: { project: 'ws-b' } },
    }, token, s1.sessionId!), ports);
    const crossBody = await cross.json() as any;
    assert.strictEqual(crossBody.result.isError, true);
    assert.match(crossBody.result.content[0].text, /bound to workspace ws-a|cannot switch/i);
  });

  await t.test('re-initialization cannot silently change a binding', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    manager.registerAuthorizedWorkspace(wsB);
    const ports = makePorts(manager, []);
    await connectExtension(manager, 'sess-ab', [wsA, wsB], 'dev-key-reinit-123456789');

    const token = await tokenFor('chatgpt');
    const s1 = await initSession(ports, token, { workspaceId: 'ws-a' });
    assert.ok(s1.sessionId);

    // Re-initialize presenting the same issued session id with a different hint.
    const again = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'initialize', params: { workspaceId: 'ws-b' },
    }, token, s1.sessionId!), ports);
    const againBody = await again.json() as any;
    assert.ok(againBody.error, 're-initialization must not rebind');
    assert.match(againBody.error.message, /immutable|cannot be silently changed/i);
    assert.strictEqual(manager.getClientBinding('chatgpt', s1.sessionId!)?.workspaceId, 'ws-a');

    // Re-initializing with the same workspace remains stable.
    const stable = await handle(mcpRequest({
      jsonrpc: '2.0', id: 3, method: 'initialize', params: { workspaceId: 'ws-a' },
    }, token, s1.sessionId!), ports);
    const stableBody = await stable.json() as any;
    assert.ok(!stableBody.error, JSON.stringify(stableBody));
    assert.strictEqual(stableBody.result.workspace.id, 'ws-a');
    assert.strictEqual(stableBody.result.mcpSessionId, s1.sessionId);
  });

  await t.test('a session id issued to one principal cannot be used by another', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    const ports = makePorts(manager, []);
    await connectExtension(manager, 'sess-principal', [wsA], 'dev-key-prin-123456789');

    const alice = await tokenFor('alice');
    const bob = await tokenFor('bob');
    const aliceInit = await initSession(ports, alice, {});
    const sid = aliceInit.sessionId!;

    // Bob presents Alice's session id -> rejected.
    const hijack = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'read_files', arguments: {} },
    }, bob, sid), ports);
    const hijackBody = await hijack.json() as any;
    assert.strictEqual(hijackBody.result.isError, true);
    assert.match(hijackBody.result.content[0].text, /does not belong|not_allowed/i);

    // Bob cannot re-initialize on Alice's session either.
    const bobReinit = await initSession(ports, bob, {});
    assert.ok(bobReinit.sessionId);
    assert.notStrictEqual(bobReinit.sessionId, sid);
  });

  // -------------------------------------------------------------------------
  // 4. Tenant isolation and binding removal keep only the right binding.
  // -------------------------------------------------------------------------
  await t.test('tenant isolation and scoped revocation preserve other sessions', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA, 'tenant-A');
    manager.registerAuthorizedWorkspace(wsB, 'tenant-B');
    const forwarded: CallFrame[] = [];
    const ports = makePorts(manager, forwarded);

    // Extension sessions authenticate with tenant claims.
    const extA = await connectTenantExtension(manager, 'sess-tA', [wsA], 'tenant-A');
    const extB = await connectTenantExtension(manager, 'sess-tB', [wsB], 'tenant-B');

    const tokenA1 = await tokenFor('chatgpt', { tenantId: 'tenant-A' });
    const tokenA2 = await tokenFor('chatgpt', { tenantId: 'tenant-A' });
    const tokenB = await tokenFor('chatgpt', { tenantId: 'tenant-B' });

    const sA1 = await initSession(ports, tokenA1, {});
    const sA2 = await initSession(ports, tokenA2, {});
    const sB = await initSession(ports, tokenB, {});
    assert.ok(sA1.sessionId && sA2.sessionId && sB.sessionId);
    assert.strictEqual(sA1.result.workspace.id, 'ws-a');
    assert.strictEqual(sA2.result.workspace.id, 'ws-a');
    assert.strictEqual(sB.result.workspace.id, 'ws-b');

    // Revoking one tenant-A session removes only its binding.
    manager.revokeMcpSession(sA1.sessionId!);
    assert.strictEqual(manager.getClientBinding('chatgpt', sA1.sessionId!, 'tenant-A'), null);
    assert.ok(manager.getClientBinding('chatgpt', sA2.sessionId!, 'tenant-A'));
    assert.ok(manager.getClientBinding('chatgpt', sB.sessionId!, 'tenant-B'));

    // Tenant-crossed id is rejected: A's id presented with B's token.
    const crossed = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'read_files', arguments: {} },
    }, tokenB, sA2.sessionId!), ports);
    const crossedBody = await crossed.json() as any;
    assert.strictEqual(crossedBody.result.isError, true);

    // The surviving tenant-A and tenant-B sessions continue independently.
    const okA = await handle(mcpRequest({
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_files', arguments: {} },
    }, tokenA2, sA2.sessionId!), ports);
    const okB = await handle(mcpRequest({
      jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_files', arguments: {} },
    }, tokenB, sB.sessionId!), ports);
    assert.ok(!(await okA.json() as any).result.isError);
    assert.ok(!(await okB.json() as any).result.isError);
    assert.strictEqual(forwarded.find(c => c.mcpSessionId === sA2.sessionId)!.workspaceId, 'ws-a');
    assert.strictEqual(forwarded.find(c => c.mcpSessionId === sB.sessionId)!.workspaceId, 'ws-b');

    extA.close();
    extB.close();
  });

  await t.test('disconnecting the extension removes the binding owned by it only', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace(wsA);
    manager.registerAuthorizedWorkspace(wsB);
    const ports = makePorts(manager, []);
    const extA = await connectExtension(manager, 'sess-da', [wsA], 'dev-key-da-123456789');
    await connectExtension(manager, 'sess-db', [wsB], 'dev-key-db-123456789');

    const token = await tokenFor('chatgpt');
    const sA = await initSession(ports, token, { workspaceId: 'ws-a' });
    const sB = await initSession(ports, token, { workspaceId: 'ws-b' });

    extA.close();
    assert.strictEqual(manager.getClientBinding('chatgpt', sA.sessionId!), null, 'the disconnected binding is removed');
    assert.ok(manager.getClientBinding('chatgpt', sB.sessionId!), 'other session\u2019s binding survives');

    const callA = await handle(mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_files', arguments: {} },
    }, token, sA.sessionId!), ports);
    assert.strictEqual((await callA.json() as any).result.isError, true);
  });
});

/** Connect an extension session that authenticates with a token bearing a tenant claim. */
async function connectTenantExtension(
  manager: SessionManager,
  sessionId: string,
  workspaces: Array<{ id: string; name: string; rootPath: string }>,
  tenantId: string
): Promise<{ close: () => void }> {
  const sock = new MockSocket() as unknown as Socket;
  let msgCb: any = null;
  let welcomed: any = null;
  const conn: WebSocketConnection = {
    socket: sock,
    send(f) {
      if (f.type === 'welcome') welcomed = f;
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
  manager.handleConnect(conn, sessionId, { tokenSecret: SECRET });
  const extToken = await signToken({ tenantId, sub: `u-${tenantId}` }, SECRET);
  await msgCb({ type: 'auth', v: 1, token: extToken });
  await msgCb({ type: 'hello', v: 1, device: 'laptop', extVersion: '1.0.0', projects: workspaces });
  assert.ok(welcomed, `expected welcome for ${sessionId}`);
  return { close: () => sock.destroy() };
}
