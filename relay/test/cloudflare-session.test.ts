import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { SessionObject } from '../src/adapters/cloudflare/session-object.js';

if (typeof (globalThis as any).WebSocketPair === 'undefined') {
  (globalThis as any).WebSocketPair = class {
    constructor() {
      const serverWs = {
        sent: [] as string[],
        closedCode: undefined as number | undefined,
        send(msg: string) { this.sent.push(msg); },
        close(code: number) { this.closedCode = code; },
      };
      const clientWs = {
        send() {},
        close() {},
      };
      return [clientWs, serverWs];
    }
  };
}

class MockSqlStorage {
  private kv = new Map<string, string>();
  exec(query: string, ...params: any[]) {
    if (query.includes('INSERT OR REPLACE')) {
      this.kv.set(params[0], params[1]);
    } else if (query.includes('SELECT value FROM kv')) {
      const val = this.kv.get(params[0]);
      return { toArray: () => val !== undefined ? [{ value: val }] : [] };
    }
    return { toArray: () => [] };
  }
}

class MockDurableObjectState {
  public sockets: any[] = [];
  storage = {
    sql: new MockSqlStorage(),
  };
  getWebSockets() {
    return this.sockets;
  }
  acceptWebSocket(ws: any) {
    this.sockets.push(ws);
  }
}

test('F-16: Cloudflare SessionObject Authentication Regression Tests', async (t) => {
  await t.test('Fails closed with 503 when no auth configuration or dev mode is provided', async () => {
    const state = new MockDurableObjectState();
    const env = {}; // No DEVICE_KEY_HASH, no DEV_MODE, no DEV_DEVICE_KEY
    const sessionObj = new SessionObject(state as any, env);

    const req = new Request('https://relay.example.com/connect', {
      headers: { Upgrade: 'websocket' },
    });

    const res = await sessionObj.fetch(req);
    assert.strictEqual(res.status, 503);
    const body = await res.text();
    assert.ok(body.includes('missing DEVICE_KEY_HASH'));
  });

  await t.test('Rejects connection with 401 when provided deviceKey hash does not match DEVICE_KEY_HASH', async () => {
    const state = new MockDurableObjectState();
    const secret = 'my-super-secret-key';
    const hash = crypto.createHash('sha256').update(secret).digest('hex');
    const env = { DEVICE_KEY_HASH: hash };
    const sessionObj = new SessionObject(state as any, env);

    const req = new Request('https://relay.example.com/connect?deviceKey=wrong-key', {
      headers: { Upgrade: 'websocket' },
    });

    const res = await sessionObj.fetch(req);
    assert.strictEqual(res.status, 401);
  });

  await t.test('Accepts connection when provided deviceKey matches DEVICE_KEY_HASH', async () => {
    const state = new MockDurableObjectState();
    const secret = 'my-super-secret-key';
    const hash = crypto.createHash('sha256').update(secret).digest('hex');
    const env = { DEVICE_KEY_HASH: hash };
    const sessionObj = new SessionObject(state as any, env);

    const req = new Request(`https://relay.example.com/connect?deviceKey=${secret}`, {
      headers: { Upgrade: 'websocket' },
    });

    const res = await sessionObj.fetch(req);
    assert.ok(res.status === 101 || res.status === 200);
  });

  await t.test('Accepts connection in DEV_MODE with valid DEV_DEVICE_KEY', async () => {
    const state = new MockDurableObjectState();
    const env = { DEV_MODE: '1', DEV_DEVICE_KEY: 'dev-key-123' };
    const sessionObj = new SessionObject(state as any, env);

    const req = new Request('https://relay.example.com/connect?deviceKey=dev-key-123', {
      headers: { Upgrade: 'websocket' },
    });

    const res = await sessionObj.fetch(req);
    assert.ok(res.status === 101 || res.status === 200);
  });

  await t.test('WebSocket message authentication: valid auth frame sends welcome and marks authenticated', async () => {
    const state = new MockDurableObjectState();
    const env = { DEV_MODE: '1', DEV_DEVICE_KEY: 'secret-key' };
    const sessionObj = new SessionObject(state as any, env);

    const serverWs = {
      sent: [] as string[],
      closedCode: undefined as number | undefined,
      send(msg: string) { this.sent.push(msg); },
      close(code: number) { this.closedCode = code; },
    };
    state.sockets.push(serverWs);

    const req = new Request('https://relay.example.com/connect', {
      headers: { Upgrade: 'websocket' },
    });
    await sessionObj.fetch(req);

    // Initialize auth state for serverWs explicitly for unit testing
    (sessionObj as any).initWebSocketAuth(serverWs, 's-test', false);

    await sessionObj.webSocketMessage(serverWs as any, JSON.stringify({ type: 'auth', deviceKey: 'secret-key' }));

    assert.ok(!serverWs.closedCode);
    const welcomeMsg = serverWs.sent.find((m: string) => m.includes('welcome'));
    assert.ok(welcomeMsg);
  });

  await t.test('WebSocket message authentication: invalid auth frame closes connection', async () => {
    const state = new MockDurableObjectState();
    const env = { DEV_MODE: '1', DEV_DEVICE_KEY: 'secret-key' };
    const sessionObj = new SessionObject(state as any, env);

    const serverWs = {
      sent: [] as string[],
      closedCode: undefined as number | undefined,
      send(msg: string) { this.sent.push(msg); },
      close(code: number) { this.closedCode = code; },
    };
    state.sockets.push(serverWs);

    const req = new Request('https://relay.example.com/connect', {
      headers: { Upgrade: 'websocket' },
    });
    await sessionObj.fetch(req);

    // Initialize auth state for serverWs explicitly for unit testing
    (sessionObj as any).initWebSocketAuth(serverWs, 's-test', false);

    await sessionObj.webSocketMessage(serverWs as any, JSON.stringify({ type: 'auth', deviceKey: 'wrong-key' }));

    assert.strictEqual(serverWs.closedCode, 4001);
  });

  await t.test('WebSocket message authentication: missing auth frame / unauthenticated non-auth operation closes connection', async () => {
    const state = new MockDurableObjectState();
    const env = { DEV_MODE: '1', DEV_DEVICE_KEY: 'secret-key' };
    const sessionObj = new SessionObject(state as any, env);

    const serverWs = {
      sent: [] as string[],
      closedCode: undefined as number | undefined,
      send(msg: string) { this.sent.push(msg); },
      close(code: number) { this.closedCode = code; },
    };
    state.sockets.push(serverWs);

    const req = new Request('https://relay.example.com/connect', {
      headers: { Upgrade: 'websocket' },
    });
    await sessionObj.fetch(req);

    (sessionObj as any).initWebSocketAuth(serverWs, 's-test', false);

    await sessionObj.webSocketMessage(serverWs as any, JSON.stringify({ type: 'hello', device: 'laptop-1' }));

    assert.strictEqual(serverWs.closedCode, 4001);
  });
});
