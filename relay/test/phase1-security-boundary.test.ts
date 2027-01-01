import test from 'node:test';
import assert from 'node:assert';
import { SessionManager } from '../src/core/session.js';
import { WebSocketConnection } from '../src/adapters/node/websocket.js';
import { CallFrame } from '@codebridge/shared';
import { signToken } from '../src/auth/tokens.js';
import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';

class MockSocket extends EventEmitter {
  public destroyed = false;
  public written: any[] = [];
  write(data: any, cb?: () => void) {
    this.written.push(data);
    if (cb) cb();
    return true;
  }
  end() {
    this.destroyed = true;
    this.emit('close');
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
}

test('Phase 1 Production Security Boundary & Multi-Tenant Isolation Tests', async (t) => {
  await t.test('1. Two simultaneous authenticated sessions with different tenants via real auth handshake', async () => {
    const tokenSecret = 'secret-token-12345';
    const manager = new SessionManager(tokenSecret);
    manager.registerAuthorizedWorkspace({ id: 'ws-a', name: 'project-a', rootPath: '/tmp/proj-a' }, 'tenant-1');
    manager.registerAuthorizedWorkspace({ id: 'ws-b', name: 'project-b', rootPath: '/tmp/proj-b' }, 'tenant-2');

    const token1 = await signToken({ tenantId: 'tenant-1', sub: 'user-1' }, tokenSecret);
    const token2 = await signToken({ tenantId: 'tenant-2', sub: 'user-2' }, tokenSecret);

    const sock1 = new MockSocket() as unknown as Socket;
    let sent1: any[] = [];
    let msgCb1: any = null;
    const conn1: WebSocketConnection = {
      socket: sock1,
      send(f) { sent1.push(f); },
      close() { sock1.destroy(); },
      onMessage(cb) { msgCb1 = cb; },
      onClose(cb) { sock1.on('close', cb); },
    };

    const sock2 = new MockSocket() as unknown as Socket;
    let sent2: any[] = [];
    let msgCb2: any = null;
    const conn2: WebSocketConnection = {
      socket: sock2,
      send(f) { sent2.push(f); },
      close() { sock2.destroy(); },
      onMessage(cb) { msgCb2 = cb; },
      onClose(cb) { sock2.on('close', cb); },
    };

    manager.handleConnect(conn1, 'sess-1', { tokenSecret });
    manager.handleConnect(conn2, 'sess-2', { tokenSecret });

    // Authenticate sess-1 with token1
    await msgCb1({ type: 'auth', v: 1, token: token1 });
    // Authenticate sess-2 with token2
    await msgCb2({ type: 'auth', v: 1, token: token2 });

    await msgCb1({
      type: 'hello',
      v: 1,
      device: 'laptop-1',
      extVersion: '1.0.0',
      projects: [
        { id: 'ws-a', name: 'project-a', rootPath: '/tmp/proj-a' },
        { id: 'ws-b', name: 'project-b', rootPath: '/tmp/proj-b' },
      ],
    });

    await msgCb2({
      type: 'hello',
      v: 1,
      device: 'laptop-2',
      extVersion: '1.0.0',
      projects: [
        { id: 'ws-a', name: 'project-a', rootPath: '/tmp/proj-a' },
        { id: 'ws-b', name: 'project-b', rootPath: '/tmp/proj-b' },
      ],
    });

    const welcome1 = sent1.find(f => f.type === 'welcome');
    const welcome2 = sent2.find(f => f.type === 'welcome');

    assert.ok(welcome1);
    assert.strictEqual(welcome1.projects.length, 1);
    assert.strictEqual(welcome1.projects[0].id, 'ws-a');

    assert.ok(welcome2);
    assert.strictEqual(welcome2.projects.length, 1);
    assert.strictEqual(welcome2.projects[0].id, 'ws-b');
  });

  await t.test('2. Missing or invalid credentials fail authentication', async () => {
    const tokenSecret = 'secret-token-12345';
    const manager = new SessionManager(tokenSecret);

    const sock = new MockSocket() as unknown as Socket;
    let closed = false;
    let msgCb: any = null;
    const conn: WebSocketConnection = {
      socket: sock,
      send() {},
      close() { closed = true; sock.destroy(); },
      onMessage(cb) { msgCb = cb; },
      onClose(cb) { sock.on('close', cb); },
    };

    manager.handleConnect(conn, 'sess-invalid', { tokenSecret });
    // Send invalid auth token
    await msgCb({ type: 'auth', v: 1, token: 'invalid-token-string' });
    assert.strictEqual(closed, true, 'Invalid auth credentials must close connection');
  });

  await t.test('3. Missing signing secret fails explicitly', async () => {
    const manager = new SessionManager('');
    const sock = new MockSocket() as unknown as Socket;
    const conn: WebSocketConnection = {
      socket: sock,
      send() {},
      close() {},
      onMessage() {},
      onClose() {},
    };

    manager.handleConnect(conn, 'sess-missing-secret');
    const session = (manager as any).sessions.get('sess-missing-secret');

    assert.throws(() => {
      manager.generateAuthEnvelope(session, []);
    }, /TOKEN_SECRET is not configured or uses default fallback/i);
  });

  await t.test('4. Authorization envelope signature verification and tampering detection', async () => {
    const tokenSecret = 'secret-token-12345';
    const manager = new SessionManager(tokenSecret);
    manager.registerAuthorizedWorkspace({ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }, 'tenant-1');

    // Build a genuinely authenticated session through the real handshake.
    const token = await signToken({ tenantId: 'tenant-1', sub: 'user-1' }, tokenSecret);
    const sock = new MockSocket() as unknown as Socket;
    let msgCb: any = null;
    const sent: any[] = [];
    const conn: WebSocketConnection = {
      socket: sock,
      send(f) { sent.push(f); },
      close() { sock.destroy(); },
      onMessage(cb) { msgCb = cb; },
      onClose(cb) { sock.on('close', cb); },
    };
    manager.handleConnect(conn, 'sess-env', { tokenSecret });
    await msgCb({ type: 'auth', v: 1, token });
    await msgCb({
      type: 'hello', v: 1, device: 'laptop-1', extVersion: '1.0.0',
      projects: [{ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }],
    });

    const welcome = sent.find(f => f.type === 'welcome');
    assert.ok(welcome && welcome.authEnvelope, 'relay must issue a signed authorization envelope');
    const env = welcome.authEnvelope;

    assert.strictEqual(manager.verifyAuthEnvelope(env), true, 'valid envelope must verify');

    // Replay of the same valid envelope must be rejected.
    assert.strictEqual(manager.verifyAuthEnvelope(env), false, 'replayed envelope must be rejected');

    // Tampered signature must fail without poisoning nonce tracking.
    const tamperedEnv = { ...env, nonce: 'fresh-nonce-1', signature: env.signature.replace(/^[a-f0-9]/, '0') };
    assert.strictEqual(manager.verifyAuthEnvelope(tamperedEnv), false);

    // Expired envelope must be rejected.
    const expiredEnv = { ...env, nonce: 'fresh-nonce-2', expiresAt: Date.now() - 1000 };
    assert.strictEqual(manager.verifyAuthEnvelope(expiredEnv), false);
  });

  await t.test('5. No global registry fallback when tenant identity is absent', async () => {
    const manager = new SessionManager('secret-token-12345');
    manager.registerAuthorizedWorkspace({ id: 'ws-global', name: 'global-proj', rootPath: '/tmp/global' });
    manager.registerAuthorizedWorkspace({ id: 'ws-tenant', name: 'tenant-proj', rootPath: '/tmp/tenant' }, 'tenant-A');

    const authorized = manager.getAuthorizedWorkspaces(undefined);
    assert.strictEqual(authorized.length, 0, 'Must produce empty authorized scope when tenant identity is absent in multi-tenant mode');
  });
});
