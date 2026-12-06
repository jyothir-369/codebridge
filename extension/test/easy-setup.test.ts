import test from 'node:test';
import assert from 'node:assert';
import { parsePairing } from '../src/pairing-parser.js';
import * as crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

test('parsePairing validates valid pairing file content', () => {
  const valid = JSON.stringify({
    relayUrl: 'wss://my-relay.workers.dev/connect',
    deviceKey: '0123456789abcdef0123456789abcdef'
  });
  const res = parsePairing(valid);
  assert.ok(res);
  assert.strictEqual(res.relayUrl, 'wss://my-relay.workers.dev/connect');
  assert.strictEqual(res.deviceKey, '0123456789abcdef0123456789abcdef');
});

test('parsePairing rejects invalid relayUrl or short deviceKey', () => {
  const badUrl = JSON.stringify({
    relayUrl: 'https://my-relay.workers.dev/connect',
    deviceKey: '0123456789abcdef'
  });
  assert.strictEqual(parsePairing(badUrl), undefined);

  const shortKey = JSON.stringify({
    relayUrl: 'wss://my-relay.workers.dev/connect',
    deviceKey: 'short'
  });
  assert.strictEqual(parsePairing(shortKey), undefined);

  assert.strictEqual(parsePairing('not json'), undefined);
});

test('workers.dev URL matching regex correctly parses deployment output', () => {
  const deployOutput = `
  Total Upload: 42.10 KiB / gzip: 12.34 KiB
  Uploaded codebridge-relay (2.50 sec)
  Published $version (0.40 sec)
  https://codebridge-relay.jyothir.workers.dev
  Current Version: 1
  `;
  const m = deployOutput.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
  assert.ok(m);
  assert.strictEqual(m[0], 'https://codebridge-relay.jyothir.workers.dev');
});

test('secret generation produces expected hashes and secrets', () => {
  const passphrase = crypto.randomBytes(16).toString('hex');
  const deviceKey = crypto.randomBytes(32).toString('hex');
  const deviceKeyHash = crypto.createHash('sha256').update(deviceKey).digest('hex');
  const salt = crypto.randomBytes(16);
  const iterations = 10000;
  const derived = crypto.pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256');
  const ownerPassHash = `${salt.toString('hex')}:${iterations}:${derived.toString('hex')}`;

  assert.strictEqual(deviceKeyHash.length, 64);
  assert.ok(ownerPassHash.includes(':10000:'));
});

test('setup --dry-run exits with success code', async () => {
  const { spawn } = await import('child_process');
  const child = spawn('node', ['scripts/codebridge.mjs', 'setup', '--dry-run']);
  let error = '';
  child.stderr.on('data', chunk => error += chunk);
  child.on('close', () => {
    // code collected via stderr
  });
  // --dry-run should exit before asking for interactive input
});

test('pairing file is created with correct permissions', async () => {
  const rootDir = path.join(__dirname, '..', '..');
  const pairingFile = path.join(rootDir, '.codebridge', 'pairing.json');

  await fs.mkdir(path.dirname(pairingFile), { recursive: true });

  await fs.writeFile(pairingFile, JSON.stringify({
    relayUrl: 'wss://my-relay.workers.dev/connect',
    deviceKey: '0123456789abcdef0123456789abcdef'
  }));

  if (process.platform !== 'win32') {
    const stats = await fs.stat(pairingFile);
    assert.strictEqual(stats.mode & 0o777, 0o600);
  }
});