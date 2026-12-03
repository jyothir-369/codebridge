import test from 'node:test';
import assert from 'node:assert';
import {
  encodeFrame,
  decodeFrame,
  Frame,
  FRAME_MAX_BYTES,
  isRequest,
  isNotification,
  makeResult,
  makeError,
  JSONRPC_PARSE_ERROR,
  JSONRPC_METHOD_NOT_FOUND,
} from '../src/index.js';

test('Frame encoding and decoding round-trip for all frame types', () => {
  const frames: Frame[] = [
    { type: 'hello', v: 1, device: 'dev-1', extVersion: '1.0.0', projects: [{ id: 'p1', name: 'proj' }] },
    { type: 'welcome', v: 1, session: 'sess-1', heartbeatMs: 25000 },
    { type: 'call', v: 1, id: 'r-12345678', tool: 'echo', args: { text: 'hello' }, deadlineMs: 20000 },
    { type: 'result', v: 1, id: 'r-12345678', ok: true, data: { status: 'ok' } },
    { type: 'chunk', v: 1, id: 'r-12345678', seq: 1, total: 2, data: 'part1' },
    { type: 'error', v: 1, id: 'r-12345678', code: 'not_found', message: 'File not found' },
    { type: 'cancel', v: 1, id: 'r-12345678' },
    { type: 'ping', v: 1, t: Date.now() },
    { type: 'pong', v: 1, t: Date.now() },
    { type: 'bye', v: 1, reason: 'shutdown' },
  ];

  for (const frame of frames) {
    const encoded = encodeFrame(frame);
    const decoded = decodeFrame(encoded);
    assert.strictEqual(decoded.ok, true);
    if (decoded.ok) {
      assert.deepStrictEqual(decoded.frame, frame);
    }
  }
});

test('Malformed JSON returns bad_frame error', () => {
  const res = decodeFrame('{ invalid json');
  assert.strictEqual(res.ok, false);
  if (!res.ok) {
    assert.strictEqual(res.code, 'bad_frame');
  }
});

test('Unknown frame type returns bad_frame error', () => {
  const res = decodeFrame(JSON.stringify({ type: 'unknown_type', v: 1 }));
  assert.strictEqual(res.ok, false);
  if (!res.ok) {
    assert.strictEqual(res.code, 'bad_frame');
  }
});

test('Oversized frame returns too_large error', () => {
  const hugeData = 'a'.repeat(FRAME_MAX_BYTES + 100);
  const frame: Frame = { type: 'chunk', v: 1, id: 'r-1', seq: 1, total: 1, data: hugeData };
  const raw = JSON.stringify(frame);
  const res = decodeFrame(raw);
  assert.strictEqual(res.ok, false);
  if (!res.ok) {
    assert.strictEqual(res.code, 'too_large');
  }

  assert.throws(() => {
    encodeFrame(frame);
  }, /exceeds maximum size/);
});

test('JSON-RPC helpers function correctly', () => {
  const req = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  assert.strictEqual(isRequest(req), true);
  assert.strictEqual(isNotification(req), false);

  const notif = { jsonrpc: '2.0', method: 'notifications/initialized' };
  assert.strictEqual(isNotification(notif), true);
  assert.strictEqual(isRequest(notif), false);

  const res = makeResult(1, { tools: [] });
  assert.deepStrictEqual(res, { jsonrpc: '2.0', id: 1, result: { tools: [] } });

  const err = makeError(1, JSONRPC_METHOD_NOT_FOUND, 'Method not found');
  assert.deepStrictEqual(err, {
    jsonrpc: '2.0',
    id: 1,
    error: { code: JSONRPC_METHOD_NOT_FOUND, message: 'Method not found' },
  });
});
