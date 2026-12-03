import test from 'node:test';
import assert from 'node:assert';
import { decodeFrame } from '../src/frames.js';
import crypto from 'node:crypto';

test('Hardening: Fuzz test decodeFrame with random bytes and strings', () => {
  for (let i = 0; i < 1000; i++) {
    // Generate random buffer or string
    const randomLength = Math.floor(Math.random() * 500);
    const randomBuf = crypto.randomBytes(randomLength);
    const randomStr = randomBuf.toString('utf-8');

    try {
      const res = decodeFrame(randomStr);
      assert.ok(typeof res.ok === 'boolean', 'decodeFrame must return result with boolean ok');
      if (!res.ok) {
        assert.ok(typeof res.code === 'string', 'Error response must have string code');
        assert.ok(typeof res.message === 'string', 'Error response must have string message');
      }
    } catch (err) {
      assert.fail(`decodeFrame threw an exception on random input: ${(err as Error).message}`);
    }
  }
});

test('Hardening: Fuzz test decodeFrame with malformed JSON structures', () => {
  const malformedInputs = [
    '{"type": "call", "v": 1',
    '{"type": "unknown", "v": 1}',
    '{"type": 123, "v": "not-a-number"}',
    'null',
    '[]',
    '"just-a-string"',
    '12345',
    '{"type": "call", "v": 1, "id": 123, "tool": "echo", "args": {}, "deadlineMs": 1000}',
  ];

  for (const input of malformedInputs) {
    const res = decodeFrame(input);
    assert.strictEqual(res.ok, false, `Expected decodeFrame to fail for input: ${input}`);
    if (!res.ok) {
      assert.ok(res.code, 'Should have error code');
    }
  }
});

test('Hardening: Load test 500 sequential operations', async () => {
  const start = Date.now();
  for (let i = 0; i < 500; i++) {
    const jsonStr = JSON.stringify({
      type: 'ping',
      v: 1,
      t: Date.now() + i,
    });
    const res = decodeFrame(jsonStr);
    assert.strictEqual(res.ok, true);
  }
  const duration = Date.now() - start;
  assert.ok(duration < 2000, `500 sequential frame decodes took too long: ${duration}ms`);
});
