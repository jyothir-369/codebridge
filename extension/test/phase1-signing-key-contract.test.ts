import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { getWorkspaceId } from '../src/workspace/projects.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { envelopeKeyId } from '@codebridge/shared';

test('Phase 1: Authorization-envelope signing-key contract', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-p1-keys-'));
  const root = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'file.ts'), 'export const x = 1;');
  fs.mkdirSync(path.join(root, '.codebridge'), { recursive: true });

  const workspaceId = getWorkspaceId(root);
  const projects = [{ id: workspaceId, name: 'workspace', rootPath: root }];

  // Three distinct credentials: device authentication, token signing, envelope signing.
  const deviceKey = crypto.randomBytes(32).toString('hex');
  const tokenSecret = crypto.randomBytes(32).toString('hex');
  const envelopeSigningSecret = crypto.randomBytes(32).toString('hex');

  await t.test('Relay signs the envelope with the dedicated key, not the device key or token secret', async () => {
    const deviceKeyHash = crypto.createHash('sha256').update(deviceKey).digest('hex');
    const { SessionManager } = await import(`../../relay/dist/src/core/session.js?t=${Date.now()}`);
    const sm = new SessionManager(tokenSecret);
    sm.setEnvelopeSigningSecret(envelopeSigningSecret);
    sm.registerAuthorizedWorkspace(projects[0]);

    let msgCb: any = null;
    const sent: any[] = [];
    const sock = {
      socket: { destroyed: false },
      send(f: any) { sent.push(f); },
      close() {},
      onMessage(cb: any) { msgCb = cb; },
      onClose() {},
    };
    sm.handleConnect(sock as any, 'sess-key', { tokenSecret, deviceKeyHash });
    await msgCb({ type: 'auth', v: 1, deviceKey });
    await msgCb({ type: 'hello', v: 1, device: 'laptop', extVersion: '1.0.0', projects });

    const welcome = sent.find(f => f.type === 'welcome');
    assert.ok(welcome?.authEnvelope, 'relay must issue a signed authorization envelope');
    const env = welcome.authEnvelope;

    // Key id identifies the dedicated envelope key, not the device key or token secret.
    assert.strictEqual(env.kid, envelopeKeyId(envelopeSigningSecret));
    assert.notStrictEqual(env.kid, envelopeKeyId(deviceKey));
    assert.notStrictEqual(env.kid, envelopeKeyId(tokenSecret));
    assert.strictEqual(sm.getEnvelopeSigningSecret(), envelopeSigningSecret);
  });

  await t.test('Extension verifies the envelope with the dedicated signing key and rejects the wrong key', async () => {
    const deviceKeyHash = crypto.createHash('sha256').update(deviceKey).digest('hex');
    const { SessionManager } = await import(`../../relay/dist/src/core/session.js?t=${Date.now()}_2`);
    const sm = new SessionManager(tokenSecret);
    sm.setEnvelopeSigningSecret(envelopeSigningSecret);
    sm.registerAuthorizedWorkspace(projects[0]);

    let msgCb: any = null;
    const sent: any[] = [];
    const sock = {
      socket: { destroyed: false },
      send(f: any) { sent.push(f); },
      close() {},
      onMessage(cb: any) { msgCb = cb; },
      onClose() {},
    };
    sm.handleConnect(sock as any, 'sess-verify', { tokenSecret, deviceKeyHash });
    await msgCb({ type: 'auth', v: 1, deviceKey });
    await msgCb({ type: 'hello', v: 1, device: 'laptop', extVersion: '1.0.0', projects });
    const env = sent.find(f => f.type === 'welcome')!.authEnvelope;

    // Production configuration: the extension holds the dedicated envelope key.
    const registry = new ToolRegistry();
    registry.bindSession('sess-verify', env, { envelopeSigningKey: envelopeSigningSecret, deviceKey });

    const res = await registry.execute('read_files', { project: workspaceId, path: 'file.ts' }, 'sess-verify') as any;
    assert.ok(res.content[0].text.includes('export const x = 1;'));

    // Wrong key only (device key does NOT verify an envelope signed with the dedicated key).
    // The envelope is genuine (unmodified), so only the key is wrong.
    const wrongRegistry = new ToolRegistry();
    assert.throws(
      () => wrongRegistry.bindSession('sess-verify', env, { deviceKey }),
      /unknown key id|invalid authorization envelope signature/i
    );

    // The token secret must not verify either.
    const tokenRegistry = new ToolRegistry();
    assert.throws(
      () => tokenRegistry.bindSession('sess-verify', env, { tokenSecret }),
      /unknown key id|invalid authorization envelope signature/i
    );
  });

  await t.test('Empty or insecure signing credentials fail closed (no hardcoded fallback)', async () => {
    const deviceKeyHash = crypto.createHash('sha256').update(deviceKey).digest('hex');
    const { SessionManager } = await import(`../../relay/dist/src/core/session.js?t=${Date.now()}_3`);
    const sm = new SessionManager(tokenSecret);
    sm.setEnvelopeSigningSecret(envelopeSigningSecret);
    sm.registerAuthorizedWorkspace(projects[0]);

    let msgCb: any = null;
    const sent: any[] = [];
    const sock = {
      socket: { destroyed: false },
      send(f: any) { sent.push(f); },
      close() {},
      onMessage(cb: any) { msgCb = cb; },
      onClose() {},
    };
    sm.handleConnect(sock as any, 'sess-fail', { tokenSecret, deviceKeyHash });
    await msgCb({ type: 'auth', v: 1, deviceKey });
    await msgCb({ type: 'hello', v: 1, device: 'laptop', extVersion: '1.0.0', projects });
    const env = sent.find(f => f.type === 'welcome')!.authEnvelope;

    const registry = new ToolRegistry();
    assert.throws(
      () => registry.bindSession('sess-fail', env, {}),
      /configured signing secret is required/i
    );
    assert.throws(
      () => registry.bindSession('sess-fail', env, 'dev-secret-key'),
      /configured signing secret is required/i
    );
    assert.throws(
      () => registry.bindSession('sess-fail', env, 'default-token-secret'),
      /configured signing secret is required/i
    );
  });

  await t.test('Single-secret deployment still works when relay uses token secret', async () => {
    const { SessionManager } = await import(`../../relay/dist/src/core/session.js?t=${Date.now()}_4`);
    const sm = new SessionManager(tokenSecret);
    // No dedicated envelope secret set: falls back to the token secret.
    sm.registerAuthorizedWorkspace(projects[0]);

    let msgCb: any = null;
    const sent: any[] = [];
    const sock = {
      socket: { destroyed: false },
      send(f: any) { sent.push(f); },
      close() {},
      onMessage(cb: any) { msgCb = cb; },
      onClose() {},
    };
    const deviceKeyHash = crypto.createHash('sha256').update(deviceKey).digest('hex');
    sm.handleConnect(sock as any, 'sess-single', { tokenSecret, deviceKeyHash });
    await msgCb({ type: 'auth', v: 1, deviceKey });
    await msgCb({ type: 'hello', v: 1, device: 'laptop', extVersion: '1.0.0', projects });
    const env = sent.find(f => f.type === 'welcome')!.authEnvelope;

    assert.strictEqual(env.kid, envelopeKeyId(tokenSecret));
    const registry = new ToolRegistry();
    registry.bindSession('sess-single', env, { tokenSecret });
    const res = await registry.execute('read_files', { project: workspaceId, path: 'file.ts' }, 'sess-single') as any;
    assert.ok(res.content[0].text.includes('export const x = 1;'));
  });

  await t.test('Envelope verification does not leak the signing key through protocol frames', async () => {
    const { SessionManager } = await import(`../../relay/dist/src/core/session.js?t=${Date.now()}_5`);
    const sm = new SessionManager(tokenSecret);
    sm.setEnvelopeSigningSecret(envelopeSigningSecret);
    sm.registerAuthorizedWorkspace(projects[0]);

    let msgCb: any = null;
    const sent: any[] = [];
    const sock = {
      socket: { destroyed: false },
      send(f: any) { sent.push(f); },
      close() {},
      onMessage(cb: any) { msgCb = cb; },
      onClose() {},
    };
    const deviceKeyHashLeak = crypto.createHash('sha256').update(deviceKey).digest('hex');
    sm.handleConnect(sock as any, 'sess-leak', { tokenSecret, deviceKeyHash: deviceKeyHashLeak });
    await msgCb({ type: 'auth', v: 1, deviceKey });
    await msgCb({ type: 'hello', v: 1, device: 'laptop', extVersion: '1.0.0', projects });

    const serialized = JSON.stringify(sent);
    assert.ok(!serialized.includes(envelopeSigningSecret), 'envelope signing key must never appear in frames');
    assert.ok(!serialized.includes(tokenSecret), 'token secret must never appear in frames');
  });

  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});
