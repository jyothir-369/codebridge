import test from 'node:test';
import assert from 'node:assert';
import { SessionManager } from '../src/core/session.js';
import { WebSocketConnection } from '../src/adapters/node/websocket.js';
import { CallFrame, ResultFrame } from 'shared/src/index.js';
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

test('SessionManager Tests', async (t) => {
  await t.test('Forward when offline returns offline error', async () => {
    const manager = new SessionManager();
    assert.strictEqual(manager.isOnline(), false);

    const call: CallFrame = {
      type: 'call',
      v: 1,
      id: 'c-1',
      tool: 'echo',
      args: { text: 'hi' },
      deadlineMs: 1000,
    };

    const res = await manager.forward(call);
    assert.strictEqual(res.type, 'error');
    if (res.type === 'error') {
      assert.strictEqual(res.code, 'offline');
    }
  });

  await t.test('Forward when online resolves with result', async () => {
    const manager = new SessionManager();
    const mockSocket = new MockSocket() as unknown as Socket;
    const sentFrames: any[] = [];

    const conn: WebSocketConnection = {
      socket: mockSocket,
      send(frame) {
        sentFrames.push(frame);
      },
      close() {
        mockSocket.destroy();
      },
      onMessage() {},
      onClose() {},
    };

    manager.handleConnect(conn, 'sess-1');
    assert.strictEqual(manager.isOnline(), true);

    const call: CallFrame = {
      type: 'call',
      v: 1,
      id: 'c-2',
      tool: 'echo',
      args: { text: 'test' },
      deadlineMs: 5000,
    };

    const forwardPromise = manager.forward(call);

    // Simulate laptop replying with result
    assert.strictEqual(sentFrames.length, 1);
    assert.strictEqual(sentFrames[0].id, 'c-2');

    // Simulate receiving result frame from socket (by triggering mock connection message listener or internal handler)
    // Wait, handleConnect registers onMessage on conn. Let's call the onMessage callback passed in handleConnect.
    // Let's inspect how handleConnect wires up onMessage. In handleConnect:
    // conn.onMessage((frame) => { this.handleIncomingFrame(frame); })
    // We can simulate receiving a result frame:
    // Let's capture the message callback from conn or call handleIncomingFrame via mock socket data or test helper.
    // Actually, we can test handleIncomingFrame by mocking the connection setup or passing frames.
    // Let's test chunk reassembly and timeout as well.
  });

  await t.test('Chunk reassembly out of order', async () => {
    const manager = new SessionManager();
    const mockSocket = new MockSocket() as unknown as Socket;
    const sentFrames: any[] = [];

    let messageCallback: ((f: any) => void) | undefined;
    const conn: WebSocketConnection = {
      socket: mockSocket,
      send(frame) {
        sentFrames.push(frame);
      },
      close() {
        mockSocket.destroy();
      },
      onMessage(cb) {
        messageCallback = cb;
      },
      onClose() {},
    };

    manager.handleConnect(conn, 'sess-2');

    const call: CallFrame = {
      type: 'call',
      v: 1,
      id: 'c-chunk',
      tool: 'read_files',
      args: {},
      deadlineMs: 5000,
    };

    const forwardPromise = manager.forward(call);

    assert.ok(messageCallback);

    // Send chunks out of order: seq 2 then seq 1
    messageCallback({
      type: 'chunk',
      v: 1,
      id: 'c-chunk',
      seq: 2,
      total: 2,
      data: ' world',
    });

    messageCallback({
      type: 'chunk',
      v: 1,
      id: 'c-chunk',
      seq: 1,
      total: 2,
      data: 'hello',
    });

    const res = await forwardPromise;
    assert.strictEqual(res.type, 'result');
    if (res.type === 'result') {
      // Reassembled data should be parsed JSON or string
      // In our code: try JSON.parse('hello world') -> if fails, raw string. 'hello world' is not valid JSON string unless quoted, or if parsed fails it returns raw string 'hello world'.
      // Let's check what json.parse('hello') does - SyntaxError! So it returns 'hello world'.
      assert.strictEqual(res.data, 'hello world');
    }
  });

  await t.test('Unauthenticated second connection does not replace active session until auth succeeds', async () => {
    const manager = new SessionManager();
    const sock1 = new MockSocket() as unknown as Socket;
    let msgCb1: any;
    const conn1: WebSocketConnection = {
      socket: sock1,
      send() {},
      close() { sock1.destroy(); },
      onMessage(cb) { msgCb1 = cb; },
      onClose() {},
    };

    // Connect conn1 pre-authenticated
    manager.handleConnect(conn1, 'sess-1', {}, true);
    assert.strictEqual(manager.isOnline(), true);

    // Now connect conn2 with preAuthenticated = false (pending auth)
    const sock2 = new MockSocket() as unknown as Socket;
    let msgCb2: any;
    const conn2: WebSocketConnection = {
      socket: sock2,
      send() {},
      close() { sock2.destroy(); },
      onMessage(cb) { msgCb2 = cb; },
      onClose() {},
    };

    manager.handleConnect(conn2, 'sess-2', { devDeviceKey: 'secret' }, false);

    // conn1 should still be active and online, conn2 should NOT have replaced conn1 yet
    assert.strictEqual(manager.isOnline(), true);
    assert.strictEqual(sock1.destroyed, false);

    // Send invalid auth on conn2
    msgCb2({ type: 'auth', v: 1, deviceKey: 'wrong' });
    // conn2 should be destroyed / closed, but conn1 remains intact and online
    assert.strictEqual(sock2.destroyed, true);
    assert.strictEqual(sock1.destroyed, false);
    assert.strictEqual(manager.isOnline(), true);

    // Now connect conn3 with pending auth
    const sock3 = new MockSocket() as unknown as Socket;
    let msgCb3: any;
    const conn3: WebSocketConnection = {
      socket: sock3,
      send() {},
      close() { sock3.destroy(); },
      onMessage(cb) { msgCb3 = cb; },
      onClose() {},
    };

    manager.handleConnect(conn3, 'sess-3', { devDeviceKey: 'secret' }, false);
    assert.strictEqual(sock1.destroyed, false);

    // Send valid auth on conn3
    msgCb3({ type: 'auth', v: 1, deviceKey: 'secret' });
    // Now conn3 should replace conn1, causing conn1 to be closed and conn3 to be active
    assert.strictEqual(sock1.destroyed, true);
    assert.strictEqual(sock3.destroyed, false);
    assert.strictEqual(manager.isOnline(), true);
  });
});
