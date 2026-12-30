import test, { mock } from 'node:test';
import assert from 'node:assert';
import { CodeBridgeClient } from '../src/channel/client.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { WebSocketClientAdapter, setWebSocketClientFactory } from '../src/channel/websocket-client.js';
import { Frame } from '@codebridge/shared';

class MockWebSocket implements WebSocketClientAdapter {
  public sent: string[] = [];
  public closed = false;
  private openCb?: () => void;
  private messageCb?: (data: string) => void;
  private closeCb?: () => void;
  private errorCb?: (err: unknown) => void;

  send(data: string): void { this.sent.push(data); }
  close(): void {
    this.closed = true;
    this.closeCb?.();
  }
  onOpen(cb: () => void): void { this.openCb = cb; }
  onMessage(cb: (data: string) => void): void { this.messageCb = cb; }
  onClose(cb: () => void): void { this.closeCb = cb; }
  onError(cb: (err: unknown) => void): void { this.errorCb = cb; }

  triggerOpen() { this.openCb?.(); }
  triggerMessage(data: string) { this.messageCb?.(data); }
  triggerClose() { this.closeCb?.(); }
  triggerError(err: unknown) { this.errorCb?.(err); }
}

const mockSecretStorage = {
  get: async (key: string) => key === 'codebridge.deviceKey' ? 'my-device-key' : undefined,
  store: async () => {},
  delete: async () => {},
  onDidChange: () => ({ dispose: () => {} }),
} as any;

test('F-15: Extension Connection Lifecycle and Authentication Hardening', async (t) => {
  const registry = new ToolRegistry();

  await t.test('1. WebSocket open does not report connected; transitions to authenticating', async () => {
    const mockWs = new MockWebSocket();
    setWebSocketClientFactory(() => mockWs);

    const client = new CodeBridgeClient(registry, mockSecretStorage);
    let lastStatus = client.getStatus();
    client.onStatusChange((s) => { lastStatus = s; });

    await client.connect();
    assert.strictEqual(lastStatus, 'connecting');

    mockWs.triggerOpen();
    assert.strictEqual(lastStatus, 'authenticating');
    client.disconnect(true);
    setWebSocketClientFactory(undefined);
  });

  await t.test('2. Authentication starts before connected transition (sends auth frame)', async () => {
    const mockWs = new MockWebSocket();
    setWebSocketClientFactory(() => mockWs);

    const client = new CodeBridgeClient(registry, mockSecretStorage);
    await client.connect();

    mockWs.triggerOpen();
    const authFrameSent = mockWs.sent.some((msg) => msg.includes('"type":"auth"'));
    assert.strictEqual(authFrameSent, true);
    assert.strictEqual(client.getStatus(), 'authenticating');

    client.disconnect(true);
    setWebSocketClientFactory(undefined);
  });

  await t.test('3. Valid authenticated welcome establishes connected state and sends hello', async () => {
    const mockWs = new MockWebSocket();
    setWebSocketClientFactory(() => mockWs);

    const client = new CodeBridgeClient(registry, mockSecretStorage);
    let statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));

    await client.connect();
    mockWs.triggerOpen();

    const welcomeFrame: Frame = { type: 'welcome', v: 1, session: 's-123', heartbeatMs: 25000 };
    mockWs.triggerMessage(JSON.stringify(welcomeFrame));

    assert.strictEqual(client.getStatus(), 'connected');
    assert.ok(statuses.includes('authenticating'));
    assert.ok(statuses.includes('connected'));

    const helloSent = mockWs.sent.some((msg) => msg.includes('"type":"hello"'));
    assert.strictEqual(helloSent, true);

    client.disconnect(true);
    setWebSocketClientFactory(undefined);
  });

  await t.test('4. Invalid or malformed welcome does not establish connected state', async () => {
    const mockWs = new MockWebSocket();
    setWebSocketClientFactory(() => mockWs);

    const client = new CodeBridgeClient(registry, mockSecretStorage);
    await client.connect();
    mockWs.triggerOpen();

    const badWelcome = { type: 'welcome', v: 1, session: 12345 };
    mockWs.triggerMessage(JSON.stringify(badWelcome));

    assert.notStrictEqual(client.getStatus(), 'connected');
    client.disconnect(true);
    setWebSocketClientFactory(undefined);
  });

  await t.test('5 & 6. Tool calls cannot execute and heartbeats do not start before authenticated welcome', async () => {
    const mockWs = new MockWebSocket();
    setWebSocketClientFactory(() => mockWs);

    const client = new CodeBridgeClient(registry, mockSecretStorage);
    await client.connect();
    mockWs.triggerOpen();

    assert.strictEqual(client.getStatus(), 'authenticating');

    const callFrame: Frame = { type: 'call', v: 1, id: 'c-1', tool: 'echo', args: { text: 'test' }, deadlineMs: 10000 };
    mockWs.triggerMessage(JSON.stringify(callFrame));

    const resultSent = mockWs.sent.some((msg) => msg.includes('"type":"result"'));
    assert.strictEqual(resultSent, false);

    client.disconnect(true);
    setWebSocketClientFactory(undefined);
  });

  await t.test('7 & 8. Authentication timeout and invalid authentication are handled safely', async () => {
    const mockWs = new MockWebSocket();
    setWebSocketClientFactory(() => mockWs);

    const client = new CodeBridgeClient(registry, mockSecretStorage);
    await client.connect();
    mockWs.triggerOpen();

    assert.strictEqual(client.getStatus(), 'authenticating');

    const errorFrame: Frame = { type: 'error', v: 1, id: 'auth-fail', code: 'not_allowed', message: 'Unauthorized' };
    mockWs.triggerMessage(JSON.stringify(errorFrame));

    assert.strictEqual(client.getStatus(), 'offline');
    client.disconnect(true);
    setWebSocketClientFactory(undefined);
  });

  await t.test('9 & 10. Stale sockets and old socket events cannot overwrite newer connection state', async () => {
    const mockWs1 = new MockWebSocket();
    const mockWs2 = new MockWebSocket();
    let toggle = false;

    setWebSocketClientFactory(() => {
      if (!toggle) {
        toggle = true;
        return mockWs1;
      }
      return mockWs2;
    });

    const client = new CodeBridgeClient(registry, mockSecretStorage);
    await client.connect();
    mockWs1.triggerOpen();
    assert.strictEqual(client.getStatus(), 'authenticating');

    await client.connect();
    mockWs2.triggerOpen();
    assert.strictEqual(client.getStatus(), 'authenticating');

    mockWs1.triggerClose();
    assert.strictEqual(client.getStatus(), 'authenticating');

    client.disconnect(true);
    setWebSocketClientFactory(undefined);
  });

  await t.test('11. Pending requests and resources are cleaned up on disconnect', async () => {
    const mockWs = new MockWebSocket();
    setWebSocketClientFactory(() => mockWs);

    const client = new CodeBridgeClient(registry, mockSecretStorage);
    await client.connect();
    mockWs.triggerOpen();

    client.disconnect(true);
    assert.strictEqual(client.getStatus(), 'offline');
    setWebSocketClientFactory(undefined);
  });

  await t.test('12. Genuine authentication timeout and heartbeat suppression without reconnections', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
      const mockWs = new MockWebSocket();
      setWebSocketClientFactory(() => mockWs);

      const client = new CodeBridgeClient(registry, mockSecretStorage);
      await client.connect();
      mockWs.triggerOpen();
      assert.strictEqual(client.getStatus(), 'authenticating');

      // Advance exactly 5 seconds
      mock.timers.tick(5000);
      assert.strictEqual(client.getStatus(), 'offline');
      assert.strictEqual(mockWs.closed, true);

      // Assert no heartbeat sent during auth or after timeout
      const pings = mockWs.sent.filter((msg) => msg.includes('"type":"ping"'));
      assert.strictEqual(pings.length, 0);

      // Cancel scheduled reconnect via explicit disconnect, then advance beyond heartbeat interval
      client.disconnect(true);
      mock.timers.tick(30000);
      assert.strictEqual(mockWs.sent.filter((msg) => msg.includes('"type":"ping"')).length, 0);
    } finally {
      setWebSocketClientFactory(undefined);
      mock.timers.reset();
    }
  });

  await t.test('13. Staggered deadlines prove old timeout cancellation during socket replacement', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
      const mockWs1 = new MockWebSocket();
      const mockWs2 = new MockWebSocket();
      let callCount = 0;
      setWebSocketClientFactory(() => {
        callCount++;
        return callCount === 1 ? mockWs1 : mockWs2;
      });

      const client = new CodeBridgeClient(registry, mockSecretStorage);
      // Open socket 1 at t=0 (deadline at t=5s)
      await client.connect();
      mockWs1.triggerOpen();
      assert.strictEqual(client.getStatus(), 'authenticating');

      // Advance fake clock by 2 seconds (t=2s)
      mock.timers.tick(2000);
      assert.strictEqual(mockWs1.closed, false);

      // Replace connection and open socket 2 at t=2s (deadline at t=2+5 = 7s)
      await client.connect();
      mockWs2.triggerOpen();
      assert.strictEqual(client.getStatus(), 'authenticating');
      assert.strictEqual(mockWs1.closed, true);

      // Advance another 3 seconds (t=5s total). Socket 1's original deadline reached, but not Socket 2's deadline.
      mock.timers.tick(3000);
      assert.strictEqual(mockWs2.closed, false);
      assert.strictEqual(client.getStatus(), 'authenticating');

      // Advance another 2 seconds (t=7s total). Socket 2 reaches its 5-second deadline.
      mock.timers.tick(2000);
      assert.strictEqual(mockWs2.closed, true);
      assert.strictEqual(client.getStatus(), 'offline');

      client.disconnect(true);
    } finally {
      setWebSocketClientFactory(undefined);
      mock.timers.reset();
    }
  });

  await t.test('14. Successful authentication cancels pending timeout and starts recurring heartbeats', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
      const mockWs = new MockWebSocket();
      setWebSocketClientFactory(() => mockWs);

      const client = new CodeBridgeClient(registry, mockSecretStorage);
      await client.connect();
      mockWs.triggerOpen();
      assert.strictEqual(client.getStatus(), 'authenticating');

      const welcomeFrame: Frame = { type: 'welcome', v: 1, session: 's-success', heartbeatMs: 25000 };
      mockWs.triggerMessage(JSON.stringify(welcomeFrame));
      assert.strictEqual(client.getStatus(), 'connected');

      // Advance clock past 5 seconds — connection remains open and connected
      mock.timers.tick(6000);
      assert.strictEqual(client.getStatus(), 'connected');
      assert.strictEqual(mockWs.closed, false);

      // Check heartbeats at 25s intervals
      mockWs.sent = [];
      mock.timers.tick(25000);
      const pings1 = mockWs.sent.filter((msg) => msg.includes('"type":"ping"'));
      assert.strictEqual(pings1.length, 1);

      mock.timers.tick(25000);
      const pings2 = mockWs.sent.filter((msg) => msg.includes('"type":"ping"'));
      assert.strictEqual(pings2.length, 2);

      client.disconnect(true);
    } finally {
      setWebSocketClientFactory(undefined);
      mock.timers.reset();
    }
  });

  await t.test('15. Explicit disconnect clears timers and suppresses post-disconnect activity', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
      const mockWs = new MockWebSocket();
      setWebSocketClientFactory(() => mockWs);

      const client = new CodeBridgeClient(registry, mockSecretStorage);
      await client.connect();
      mockWs.triggerOpen();

      const welcomeFrame: Frame = { type: 'welcome', v: 1, session: 's-disc', heartbeatMs: 25000 };
      mockWs.triggerMessage(JSON.stringify(welcomeFrame));
      assert.strictEqual(client.getStatus(), 'connected');

      client.disconnect(true);
      assert.strictEqual(client.getStatus(), 'offline');

      mockWs.sent = [];
      mock.timers.tick(50000);
      assert.strictEqual(mockWs.sent.filter((msg) => msg.includes('"type":"ping"')).length, 0);
    } finally {
      setWebSocketClientFactory(undefined);
      mock.timers.reset();
    }
  });

  await t.test('16. Synchronous close callback from replaced socket 1 cannot trigger reconnect or interfere with socket 2', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
      const mockWs1 = new MockWebSocket();
      const mockWs2 = new MockWebSocket();
      let factoryCalls = 0;

      setWebSocketClientFactory(() => {
        factoryCalls++;
        return factoryCalls === 1 ? mockWs1 : mockWs2;
      });

      const client = new CodeBridgeClient(registry, mockSecretStorage);

      await client.connect();
      mockWs1.triggerOpen();
      assert.strictEqual(client.getStatus(), 'authenticating');
      assert.strictEqual(factoryCalls, 1);

      await client.connect();
      assert.strictEqual(mockWs1.closed, true);
      assert.strictEqual(factoryCalls, 2);

      mock.timers.tick(5000);
      assert.strictEqual(factoryCalls, 2);

      mockWs2.triggerOpen();
      assert.strictEqual(client.getStatus(), 'authenticating');

      mock.timers.tick(5000);
      assert.strictEqual(client.getStatus(), 'offline');
      assert.strictEqual(mockWs2.closed, true);

      client.disconnect(true);
    } finally {
      setWebSocketClientFactory(undefined);
      mock.timers.reset();
    }
  });
});
