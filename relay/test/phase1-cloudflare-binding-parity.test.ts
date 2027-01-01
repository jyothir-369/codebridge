import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { SessionObject } from '../src/adapters/cloudflare/session-object.js';
import { handle } from '../src/core/router.js';
import { signToken } from '../src/auth/tokens.js';

let lastServerSocket: any = null;
class TestWebSocketPair {
  constructor() {
    const sent: string[] = [];
    const serverWs = {
      sent,
      closedCode: undefined as number | undefined,
      send(msg: string) { sent.push(msg); },
      close(code: number) { this.closedCode = code; },
    };
    lastServerSocket = serverWs;
    return [{ send() {}, close() {} }, serverWs];
  }
}
(globalThis as any).WebSocketPair = TestWebSocketPair;

class MockSqlStorage {
  private kv = new Map<string, string>();
  exec(query: string, ...params: any[]) {
    if (query.includes('INSERT OR REPLACE')) this.kv.set(params[0], params[1]);
    else if (query.includes('SELECT value FROM kv')) {
      const v = this.kv.get(params[0]);
      return { toArray: () => v !== undefined ? [{ value: v }] : [] };
    } else if (query.includes('SELECT key FROM kv')) {
      return { toArray: () => [...this.kv.keys()].map(key => ({ key })) };
    } else if (query.includes('DELETE FROM kv')) this.kv.delete(params[0]);
    return { toArray: () => [] };
  }
}
class MockDurableObjectState {
  storage = { sql: new MockSqlStorage() };
  getWebSockets() { return []; }
  acceptWebSocket() {}
}

const TOKEN_SECRET = 'phase1-cf-binding-token-secret-0001';
const DEVICE_KEY = 'phase1-cf-device-key-00000001';
const ENVELOPE_KEY = 'phase1-cf-envelope-signing-key-0001';
const BASE = 'https://relay.example.com';

function makeObject() {
  const state = new MockDurableObjectState();
  return new SessionObject(state as any, {
    DEV_MODE: '1',
    DEV_DEVICE_KEY: DEVICE_KEY,
    TOKEN_SECRET,
    ENVELOPE_SIGNING_SECRET: ENVELOPE_KEY,
  });
}

async function connectExtension(obj: SessionObject, tenantId: string, projects: any[]) {
  const token = await signToken({ tenantId, sub: `u-${tenantId}` }, TOKEN_SECRET);
  lastServerSocket = null;
  const req = new Request(`${BASE}/connect?deviceKey=${encodeURIComponent(token)}`, { headers: { Upgrade: 'websocket' } });
  await obj.fetch(req);
  const ws = lastServerSocket;
  assert.ok(ws);
  await obj.webSocketMessage(ws as any, JSON.stringify({ type: 'hello', v: 1, device: 'laptop', extVersion: '1.0.0', projects }));
  const welcome = ws.sent.map((m: string) => JSON.parse(m)).find((f: any) => f.type === 'welcome');
  assert.ok(welcome, 'expected welcome');
  return { ws, welcome };
}

test('Phase 1: Cloudflare Durable Object MCP binding parity', async (t) => {
  const wsA = { id: 'ws-a', name: 'projA', rootPath: '/tmp/projA' };
  const wsB = { id: 'ws-b', name: 'projB', rootPath: '/tmp/projB' };

  function mcp(body: object, token: string, sessionId?: string) {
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

  await t.test('CF: envelope is signed with the dedicated envelope key and carries its kid', async () => {
    const obj = makeObject();
    obj.registerAuthorizedWorkspace(wsA, 'tenant-A');
    const { welcome } = await connectExtension(obj, 'tenant-A', [wsA]);
    const env = welcome.authEnvelope;
    assert.ok(env);
    // kid identifies the dedicated envelope key, not the token secret.
    const expectedKid = crypto.createHash('sha256').update(ENVELOPE_KEY).digest('hex').substring(0, 8);
    assert.strictEqual(env.kid, expectedKid);
    assert.strictEqual(obj.getEnvelopeSigningSecret(), ENVELOPE_KEY);
  });

  await t.test('CF: initialize binds the client and tools/call stamps the bound workspace; spoofing refused', async () => {
    const obj = makeObject();
    obj.registerAuthorizedWorkspace(wsA, 'tenant-A');
    obj.registerAuthorizedWorkspace(wsB, 'tenant-A');
    const { ws } = await connectExtension(obj, 'tenant-A', [wsA, wsB]);
    // Answer call frames the way the extension does.
    ws.send = (msg: string) => {
      const frame = JSON.parse(msg);
      if (frame.type === 'call') {
        queueMicrotask(() => {
          void obj.webSocketMessage(ws as any, JSON.stringify({
            type: 'result', v: 1, id: frame.id, ok: true,
            data: { content: [{ type: 'text', text: `ws=${frame.workspaceId}` }] },
          }));
        });
      }
    };

    const token = await signToken({ client: 'chatgpt', tenantId: 'tenant-A', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, TOKEN_SECRET);

    const initRes = await handle(mcp({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspaceId: 'ws-a' },
    }, token), obj);
    const initBody = await initRes.json() as any;
    assert.strictEqual(initBody.result.workspace.id, 'ws-a');
    const sid = initRes.headers.get('mcp-session-id');
    assert.ok(sid, 'CF initialize must issue a server-generated Mcp-Session-Id');
    assert.strictEqual(initBody.result.mcpSessionId, sid);
    assert.strictEqual(obj.getClientBinding('chatgpt', sid, 'tenant-A')?.workspaceId, 'ws-a');

    // Spoofing through args.project is refused before forwarding.
    const spoofRes = await handle(mcp({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'read_files', arguments: { project: 'ws-b' } },
    }, token, sid!), obj);
    const spoofBody = await spoofRes.json() as any;
    assert.strictEqual(spoofBody.result.isError, true);
    assert.match(spoofBody.result.content[0].text, /bound to workspace ws-a|cannot switch/i);

    // A tool call without the issued session identity is refused.
    const noSidRes = await handle(mcp({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'read_files', arguments: {} },
    }, token), obj);
    const noSidBody = await noSidRes.json() as any;
    assert.strictEqual(noSidBody.result.isError, true);
    assert.match(noSidBody.result.content[0].text, /Mcp-Session-Id|not_allowed/i);

    // The bound workspace is accepted.
    const okRes = await handle(mcp({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'read_files', arguments: { project: 'ws-a' } },
    }, token, sid!), obj);
    const okBody = await okRes.json() as any;
    assert.ok(!okBody.result.isError, JSON.stringify(okBody));
    assert.ok(okBody.result.content[0].text.includes('ws=ws-a'));
  });

  await t.test('CF: disconnect removes the client binding', async () => {
    const obj = makeObject();
    obj.registerAuthorizedWorkspace(wsA, 'tenant-A');
    const { ws } = await connectExtension(obj, 'tenant-A', [wsA]);
    const token = await signToken({ client: 'chatgpt', tenantId: 'tenant-A', aud: `${BASE}/mcp`, exp: Math.floor(Date.now() / 1000) + 3600 }, TOKEN_SECRET);
    await handle(mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, token), obj);
    assert.ok(obj.getClientBinding('chatgpt'));

    await obj.webSocketClose(ws as any, 1000, 'bye', true);
    assert.strictEqual(obj.getClientBinding('chatgpt'), null);
  });
});
