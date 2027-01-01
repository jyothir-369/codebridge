import test from 'node:test';
import assert from 'node:assert';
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

const SECRET = 'phase1-registry-secret-777';

async function authenticate(manager: SessionManager, sessionId: string, token: string) {
  const sent: any[] = [];
  const closed = { value: false };
  const { conn, getCb } = makeConn(sent, closed);
  manager.handleConnect(conn, sessionId, { tokenSecret: SECRET });
  await getCb()({ type: 'auth', v: 1, token });
  return { sent, closed, msg: (f: any) => getCb()(f) };
}

test('Phase 1: Tenant-scoped workspace registry', async (t) => {
  await t.test('Tenant A cannot access Tenant B workspace registry', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace({ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }, 'tenant-A');
    manager.registerAuthorizedWorkspace({ id: 'ws-b', name: 'b', rootPath: '/tmp/b' }, 'tenant-B');

    const tokenA = await signToken({ tenantId: 'tenant-A', sub: 'uA' }, SECRET);
    const auth = await authenticate(manager, 'sess-A', tokenA);
    await auth.msg({
      type: 'hello', v: 1, device: 'd', extVersion: '1.0.0',
      projects: [{ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }, { id: 'ws-b', name: 'b', rootPath: '/tmp/b' }],
    });
    const welcome = auth.sent.find((f) => f.type === 'welcome');
    assert.ok(welcome);
    assert.deepStrictEqual(welcome.projects.map((p: any) => p.id), ['ws-a']);
  });

  await t.test('Unknown tenant gets an empty authorization scope (no global fallback)', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace({ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }, 'tenant-A');
    const tokenX = await signToken({ tenantId: 'tenant-X', sub: 'uX' }, SECRET);
    const auth = await authenticate(manager, 'sess-X', tokenX);
    await auth.msg({
      type: 'hello', v: 1, device: 'd', extVersion: '1.0.0',
      projects: [{ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }],
    });
    const welcome = auth.sent.find((f) => f.type === 'welcome');
    assert.ok(welcome);
    assert.strictEqual(welcome.projects.length, 0);
  });

  await t.test('Unknown workspace fails closed (never advertised or authorized)', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace({ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }, 'tenant-A');
    const tokenA = await signToken({ tenantId: 'tenant-A', sub: 'uA' }, SECRET);
    const auth = await authenticate(manager, 'sess-unknown', tokenA);
    await auth.msg({
      type: 'hello', v: 1, device: 'd', extVersion: '1.0.0',
      projects: [{ id: 'ws-does-not-exist', name: 'x', rootPath: '/tmp/x' }],
    });
    const welcome = auth.sent.find((f) => f.type === 'welcome');
    assert.ok(welcome);
    assert.strictEqual(welcome.projects.length, 0);
  });

  await t.test('Workspace ID spoofing (id matches, root does not) is rejected', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace({ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }, 'tenant-A');
    const tokenA = await signToken({ tenantId: 'tenant-A', sub: 'uA' }, SECRET);
    const auth = await authenticate(manager, 'sess-spoof-root', tokenA);
    // Advertise the right ID but a different canonical root.
    await auth.msg({
      type: 'hello', v: 1, device: 'd', extVersion: '1.0.0',
      projects: [{ id: 'ws-a', name: 'a', rootPath: '/tmp/evil' }],
    });
    const welcome = auth.sent.find((f) => f.type === 'welcome');
    assert.ok(welcome);
    assert.strictEqual(welcome.projects.length, 0);
  });

  await t.test('Workspace binding is immutable after welcome', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace({ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }, 'tenant-A');
    manager.registerAuthorizedWorkspace({ id: 'ws-b', name: 'b', rootPath: '/tmp/b' }, 'tenant-A');
    const tokenA = await signToken({ tenantId: 'tenant-A', sub: 'uA' }, SECRET);
    const auth = await authenticate(manager, 'sess-immut', tokenA);
    await auth.msg({
      type: 'hello', v: 1, device: 'd', extVersion: '1.0.0',
      projects: [{ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }],
    });
    const firstWelcome = auth.sent.find((f) => f.type === 'welcome');
    assert.ok(firstWelcome);
    assert.strictEqual(firstWelcome.projects.length, 1);

    // Attempt to switch to a different workspace on the same authenticated session.
    await auth.msg({
      type: 'hello', v: 1, device: 'd', extVersion: '1.0.0',
      projects: [{ id: 'ws-b', name: 'b', rootPath: '/tmp/b' }],
    });
    const welcomes = auth.sent.filter((f) => f.type === 'welcome');
    assert.strictEqual(welcomes.length, 1, 'must not issue a second welcome switching workspace');
    const err = auth.sent.find((f) => f.type === 'error' && f.id === 'workspace-binding');
    assert.ok(err, 'must reject workspace rebinding');
  });

  await t.test('Explicit AI-client -> workspace binding: authorized succeeds, unauthorized/immutable fails', async () => {
    const manager = new SessionManager(SECRET);
    manager.registerAuthorizedWorkspace({ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }, 'tenant-A');
    manager.registerAuthorizedWorkspace({ id: 'ws-b', name: 'b', rootPath: '/tmp/b' }, 'tenant-A');
    const tokenA = await signToken({ tenantId: 'tenant-A', sub: 'uA' }, SECRET);
    const auth = await authenticate(manager, 'sess-bind', tokenA);
    await auth.msg({
      type: 'hello', v: 1, device: 'd', extVersion: '1.0.0',
      projects: [{ id: 'ws-a', name: 'a', rootPath: '/tmp/a' }],
    });

    // AI client selects an authorized workspace -> succeeds and is immutable.
    // Bindings are scoped to a server-issued MCP session identity.
    const mcpSession = manager.createMcpSession('client-chatgpt', 'tenant-A');
    const binding = manager.bindClientWorkspace('client-chatgpt', 'sess-bind', 'ws-a', mcpSession.mcpSessionId);
    assert.strictEqual(binding.workspaceId, 'ws-a');
    assert.strictEqual(binding.sessionId, 'sess-bind');
    assert.ok(manager.getClientBinding('client-chatgpt'));

    // A binding cannot be created without a server-issued MCP session.
    assert.throws(() => manager.bindClientWorkspace('client-chatgpt', 'sess-bind', 'ws-a'), /not_allowed/i);

    // Attempt to switch to a workspace not authorized for this session -> rejected.
    assert.throws(() => manager.bindClientWorkspace('client-chatgpt', 'sess-bind', 'ws-b', mcpSession.mcpSessionId), /immutable|not allowed|not_allowed/i);
    // Attempt to bind an unknown workspace -> rejected.
    assert.throws(() => manager.bindClientWorkspace('client-gemini', 'sess-bind', 'ws-nope', mcpSession.mcpSessionId), /not_allowed/i);
    // Attempt to bind from an unauthenticated session -> rejected.
    assert.throws(() => manager.bindClientWorkspace('client-gemini', 'sess-nope', 'ws-a', mcpSession.mcpSessionId), /not_allowed/i);
  });
});
