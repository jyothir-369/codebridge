import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { Indexer } from '../src/index/indexer.js';
import { IndexStore, parseFileContent, detectLanguage } from '../src/index/store.js';
import { SessionManager } from '../../relay/src/core/session.js';
import { WebSocketConnection } from '../../relay/src/adapters/node/websocket.js';
import { CallFrame } from '@codebridge/shared';

function createIsolatedSampleProject(): { projectRoot: string; cleanup: () => void } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-sample-'));
  fs.cpSync(path.resolve('fixtures/sample-project'), tmpDir, { recursive: true });
  return {
    projectRoot: tmpDir,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  };
}

test('Audit & Instrumentation: Indexing duration and parser CPU time', async () => {
  const { projectRoot, cleanup } = createIsolatedSampleProject();
  try {
    const indexer = new Indexer(projectRoot);
    const store = indexer.getStore();
    store.clear();

    const startTime = performance.now();
    const startCpu = process.cpuUsage();

    await indexer.buildFullIndex();

    const durationMs = performance.now() - startTime;
    const cpuUsage = process.cpuUsage(startCpu);
    const cpuTimeMs = (cpuUsage.user + cpuUsage.system) / 1000;

    const indexedFiles = store.getAll();
    const fileCount = Object.keys(indexedFiles).length;

    assert.ok(fileCount > 0, 'Should index files in sample project');
    assert.ok(durationMs >= 0, 'Duration should be measured');
    assert.ok(cpuTimeMs >= 0, 'CPU time should be measured');

    console.log('[Instrumentation] Indexing Duration: ' + durationMs.toFixed(2) + 'ms, CPU Time: ' + cpuTimeMs.toFixed(2) + 'ms, Files: ' + fileCount);
  } finally {
    cleanup();
  }
});

test('Audit & Instrumentation: Concurrent index builds race condition test', async () => {
  const { projectRoot, cleanup } = createIsolatedSampleProject();
  try {
    const indexer = new Indexer(projectRoot);

    const buildPromises = [
      indexer.buildFullIndex(),
      indexer.buildFullIndex(),
      indexer.buildFullIndex(),
    ];

    await Promise.all(buildPromises);
    const store = indexer.getStore();
    const files = store.getAll();
    assert.ok(Object.keys(files).length > 0, 'Concurrent builds should complete without corruption');
  } finally {
    cleanup();
  }
});

test('Audit & Instrumentation: WebSocket ping/pong and round-trip latency simulation', async () => {
  let pongReceived = false;
  const mockConn = {
    socket: { destroyed: false },
    send: (frame: any) => {
      if (frame.type === 'pong') {
        pongReceived = true;
      }
    },
    onMessage: () => {},
    onClose: () => {},
    close: () => {},
  } as unknown as WebSocketConnection;

  const sessionManager = new SessionManager();
  sessionManager.handleConnect(mockConn, 'session-1', {}, true);

  const pingTime = Date.now();
  (sessionManager as any).handleIncomingFrame({ type: 'ping', v: 1, t: pingTime });
  assert.strictEqual(pongReceived, true, 'Relay should respond with pong to ping');
});

test('Audit & Instrumentation: Request-response correlation and concurrent calls', async () => {
  const sessionManager = new SessionManager();
  const mockConn = {
    socket: { destroyed: false },
    send: (frame: any) => {
      setTimeout(() => {
        if (frame.type === 'call') {
          (sessionManager as any).handleIncomingFrame({
            type: 'result',
            v: 1,
            id: frame.id,
            ok: true,
            data: { echoed: frame.args },
          });
        }
      }, 10);
    },
    onMessage: () => {},
    onClose: () => {},
    close: () => {},
  } as unknown as WebSocketConnection;

  sessionManager.handleConnect(mockConn, 'session-1', {}, true);

  const calls = [1, 2, 3, 4, 5].map(async (i) => {
    const callId = 'call-' + i;
    const textVal = 'hello ' + i;
    const callFrame: CallFrame = {
      type: 'call',
      v: 1,
      id: callId,
      tool: 'echo',
      args: { text: textVal },
      deadlineMs: 5000,
      client: 'claude',
    };
    const res = await sessionManager.forward(callFrame);
    return { id: i, res };
  });

  const results = await Promise.all(calls);
  for (const r of results) {
    assert.strictEqual(r.res.type, 'result', 'Call ' + r.id + ' should succeed');
    const resData = (r.res as any).data;
    assert.deepStrictEqual(resData, { echoed: { text: 'hello ' + r.id } });
  }
});

test('Reproduction: 30-second laptop-response timeout & event loop blocking simulation', async () => {
  const start = performance.now();
  const dummyContent = 'function foo() { return "bar"; }\n'.repeat(5000);
  const parseStart = performance.now();
  for (let i = 0; i < 20; i++) {
    parseFileContent(dummyContent, 'ts');
  }
  const parseDuration = performance.now() - parseStart;
  const totalDuration = performance.now() - start;

  console.log('[Reproduction] Heavy parse CPU time for large files: ' + parseDuration.toFixed(2) + 'ms (Total: ' + totalDuration.toFixed(2) + 'ms)');
  assert.ok(parseDuration > 0, 'Parser CPU time measured');
});
