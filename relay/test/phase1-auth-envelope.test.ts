import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { SessionManager } from '../src/core/session.js';
import { WebSocketConnection } from '../src/adapters/node/websocket.js';
import { signToken } from '../src/auth/tokens.js';
import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';

class MockSocket extends EventEmitter {
  public destroyed = false;
  write(_data: any, cb?: () => void) { if (cb) cb(); return true; }
  end() { this.destroyed = true; this.emit('close'); }
  destroy() { this.destroyed = true; this.emit('close'); }
}

function makeConn(sent: any[], closed: { value: boolean }) {
  const sock = new MockSocket() as unknown as Socket;
  let msgCb: any = null;
  const conn: WebSocketConnection = {
    socket: sock,
    send(f) { sent.push(f); },
    close() { closed.value = true; sock.destroy(); },
    onMessage(cb) { msgCb = cb; },
    onClose(cb) { sock.on('close', cb); },
  };
  return { conn, getCb: () => msgCb };
}

test('Phase 1: Authorization envelope lifecycle', async (t) => {
  const secret = 'phase1-envelope-secret-999';

  await t.test('Valid envelope verifies; tampered signature rejected', async () => {
    const manager = new SessionManager(secret);
    manager.registerAuthorizedWorkspace({ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }, 'tenant-1');
    const token = await signToken({ tenantId: 'tenant-1', sub: 'u1' }, secret);
    const sent: any[] = [];
    const closed = { value: false };
    const { conn, getCb } = makeConn(sent, closed);
    manager.handleConnect(conn, 'sess-1', { tokenSecret: secret });
    await getCb()({ type: 'auth', v: 1, token });
    await getCb()({ type: 'hello', v: 1, device: 'd', extVersion: '1.0.0', projects: [{ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }] });
    const welcome = sent.find((f) => f.type === 'welcome');
    assert.ok(welcome?.authEnvelope);
    const env = welcome.authEnvelope;

    assert.strictEqual(manager.verifyAuthEnvelope(env), true);
    const tampered = { ...env, nonce: crypto.randomUUID(), signature: env.signature.slice(0, -1) + (env.signature.endsWith('0') ? '1' : '0') };
    assert.strictEqual(manager.verifyAuthEnvelope(tampered), false);
  });

  await t.test('Expired envelope is rejected', async () => {
    const manager = new SessionManager(secret);
    manager.registerAuthorizedWorkspace({ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }, 'tenant-1');
    const token = await signToken({ tenantId: 'tenant-1', sub: 'u1' }, secret);
    const sent: any[] = [];
    const closed = { value: false };
    const { conn, getCb } = makeConn(sent, closed);
    manager.handleConnect(conn, 'sess-exp', { tokenSecret: secret });
    await getCb()({ type: 'auth', v: 1, token });
    await getCb()({ type: 'hello', v: 1, device: 'd', extVersion: '1.0.0', projects: [{ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }] });
    const env = sent.find((f) => f.type === 'welcome')!.authEnvelope;
    assert.strictEqual(manager.verifyAuthEnvelope({ ...env, expiresAt: Date.now() - 1000 }), false);
  });

  await t.test('Replayed envelope is rejected, and invalid signature cannot poison nonce tracking', async () => {
    const manager = new SessionManager(secret);
    manager.registerAuthorizedWorkspace({ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }, 'tenant-1');
    const token = await signToken({ tenantId: 'tenant-1', sub: 'u1' }, secret);
    const sent: any[] = [];
    const closed = { value: false };
    const { conn, getCb } = makeConn(sent, closed);
    manager.handleConnect(conn, 'sess-replay', { tokenSecret: secret });
    await getCb()({ type: 'auth', v: 1, token });
    await getCb()({ type: 'hello', v: 1, device: 'd', extVersion: '1.0.0', projects: [{ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }] });
    const env = sent.find((f) => f.type === 'welcome')!.authEnvelope;

    // Invalid signature must be rejected without consuming the nonce.
    const forged = { ...env, signature: 'deadbeef'.repeat(8) };
    assert.strictEqual(manager.verifyAuthEnvelope(forged), false);

    // Then a genuine first use verifies, and a replay is rejected.
    assert.strictEqual(manager.verifyAuthEnvelope(env), true);
    assert.strictEqual(manager.verifyAuthEnvelope(env), false);
  });

  await t.test('Nonce capacity handling fails closed without evicting still-valid nonces', async () => {
    const manager = new SessionManager(secret);
    manager.registerAuthorizedWorkspace({ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }, 'tenant-1');
    const token = await signToken({ tenantId: 'tenant-1', sub: 'u1' }, secret);
    const sent: any[] = [];
    const closed = { value: false };
    const { conn, getCb } = makeConn(sent, closed);
    manager.handleConnect(conn, 'sess-cap', { tokenSecret: secret });
    await getCb()({ type: 'auth', v: 1, token });
    await getCb()({ type: 'hello', v: 1, device: 'd', extVersion: '1.0.0', projects: [{ id: 'ws-1', name: 'p1', rootPath: '/tmp/p1' }] });
    const env = sent.find((f) => f.type === 'welcome')!.authEnvelope;

    // Fill the bounded replay cache with still-valid nonces.
    const used: Map<string, number> = (manager as any).usedEnvelopeNonces;
    const capacity = (SessionManager as any).MAX_ENVELOPE_NONCES as number;
    assert.ok(capacity > 0);
    for (let i = 0; i < capacity; i++) {
      used.set(`synthetic-${i}`, Date.now() + 60_000);
    }

    // The unused genuine envelope must now fail closed (capacity exhausted) rather than evicting a valid nonce.
    assert.strictEqual(manager.verifyAuthEnvelope(env), false);
    // Existing valid nonces must not have been evicted.
    assert.strictEqual(used.size, capacity);
    assert.ok(used.has('synthetic-0'));
  });

  await t.test('Caller cannot inject a tenant ID into an unauthenticated session', async () => {
    const manager = new SessionManager(secret);
    manager.registerAuthorizedWorkspace({ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }, 'tenant-victim');
    const sent: any[] = [];
    const closed = { value: false };
    const { conn, getCb } = makeConn(sent, closed);
    manager.handleConnect(conn, 'sess-inject', { tokenSecret: secret });

    // Send a hello with a forged tenantId field before authentication.
    await getCb()({ type: 'hello', v: 1, device: 'd', extVersion: '1.0.0', projects: [{ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }], tenantId: 'tenant-victim' });
    // Not authenticated -> connection must be closed and no welcome issued.
    assert.strictEqual(closed.value, true);
    assert.strictEqual(sent.some((f) => f.type === 'welcome'), false);
    assert.strictEqual(manager.getSessionIdentity('sess-inject'), null);
  });

  await t.test('Public API cannot create a pre-authenticated session', () => {
    const manager = new SessionManager(secret);
    // Verify the legacy/unsafe boolean-based helper names are gone.
    assert.strictEqual(typeof (manager as any).initWebSocketAuth, 'undefined');
    assert.strictEqual(typeof (manager as any).createPreAuthenticatedSession, 'undefined');
    // handleConnect must never accept tenantId / preAuthenticated config as proof of auth.
    const sent: any[] = [];
    const closed = { value: false };
    const { conn } = makeConn(sent, closed);
    manager.handleConnect(conn, 'sess-spoof', { preAuthenticated: true, tenantId: 'tenant-victim', authenticated: true } as any);
    assert.strictEqual(manager.getSessionIdentity('sess-spoof'), null);
    assert.strictEqual(manager.isOnline(), false);
  });
});
