import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { getCanonicalWorkspaceRoot, getWorkspaceId, getEnabledProjects } from '../src/workspace/projects.js';
import { ToolRegistry } from '../src/tools/registry.js';

test('Phase 1 E2E: Real authenticated relay handshake → signed welcome authEnvelope → extension verification → tool execution', async () => {
  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-e2e-a-'));
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-e2e-b-'));
  const origFolders = vscode.workspace.workspaceFolders;

  try {
    fs.writeFileSync(path.join(tmpA, 'fileA.ts'), 'export const a = 100;');
    fs.writeFileSync(path.join(tmpB, 'fileB.ts'), 'export const b = 200;');
    fs.mkdirSync(path.join(tmpA, '.codebridge'), { recursive: true });
    fs.mkdirSync(path.join(tmpB, '.codebridge'), { recursive: true });

    (vscode.workspace as any).workspaceFolders = [
      { name: 'projA', uri: { fsPath: tmpA } },
      { name: 'projB', uri: { fsPath: tmpB } },
    ];

    const enabledProjects = getEnabledProjects();
    const projA = enabledProjects.find(p => p.name === 'projA');
    const projB = enabledProjects.find(p => p.name === 'projB');
    assert.ok(projA);
    assert.ok(projB);

    const projTenantA = { id: projA.id, name: 'projA', rootPath: tmpA };
    const projTenantB = { id: projB.id, name: 'projB', rootPath: tmpB };

    // 1. Setup Relay SessionManager with tenant isolation and secure secret
    const secureSecret = 'secure-token-secret-12345';
    const { SessionManager } = await import(`../../relay/dist/src/core/session.js?t=${Date.now()}`);
    const { signToken } = await import(`../../relay/dist/src/auth/tokens.js?t=${Date.now()}`);
    const sm = new SessionManager(secureSecret);
    sm.registerAuthorizedWorkspace(projTenantA, 'tenant-A');
    sm.registerAuthorizedWorkspace(projTenantB, 'tenant-B');

    const tokenA = await signToken({ tenantId: 'tenant-A', sub: 'user-A' }, secureSecret);

    // 2. Test Tenant A Handshake & successful read_files path with signed authEnvelope verification
    let welcomeTenantA: any = null;
    let msgCbA: any = null;
    const sockA = {
      socket: { destroyed: false },
      send(frame: any) {
        if (frame && frame.type === 'welcome') {
          welcomeTenantA = frame;
        }
      },
      close() {},
      onMessage(cb: any) { msgCbA = cb; },
      onClose() {},
    };

    sm.handleConnect(sockA as any, 'session-tenant-a', { tokenSecret: secureSecret });
    assert.ok(msgCbA);

    // Genuine authentication handshake
    await msgCbA({ type: 'auth', v: 1, token: tokenA });

    msgCbA({
      type: 'hello',
      v: 1,
      device: 'dev-a',
      projects: [projTenantA],
    });

    assert.ok(welcomeTenantA);
    assert.ok(welcomeTenantA.authEnvelope);
    assert.strictEqual(welcomeTenantA.projects.length, 1);
    assert.strictEqual(welcomeTenantA.projects[0].id, projTenantA.id);

    // Rejection of raw project arrays
    const registryA = new ToolRegistry();
    assert.throws(() => {
      registryA.bindSession(welcomeTenantA.session, welcomeTenantA.projects, secureSecret);
    }, /Raw project arrays are prohibited/i);

    // Successful binding with signed authEnvelope
    registryA.bindSession(welcomeTenantA.session, welcomeTenantA.authEnvelope, secureSecret);

    // Successful read_files on Tenant A workspace
    const resA = await registryA.execute('read_files', { project: projTenantA.id, path: 'fileA.ts' }, welcomeTenantA.session) as any;
    assert.ok(resA);
    assert.ok(resA.content[0].text.includes('export const a = 100;'));

    // 3. Unauthorized Tenant Crossover: Tenant A session trying to read Tenant B workspace
    let threwCrossover = false;
    try {
      await registryA.execute('read_files', { project: projTenantB.id, path: 'fileB.ts' }, welcomeTenantA.session);
    } catch (err: any) {
      threwCrossover = true;
      assert.ok(/not_allowed|unauthorized|not found/i.test(err?.message));
    }
    assert.strictEqual(threwCrossover, true, 'Tenant A session must be denied access to Tenant B workspace (unauthorized tenant crossover)');

    // 4. Duplicate Welcome prevention
    let welcomeCount = 0;
    let msgCbDup: any = null;
    const sockDuplicate = {
      socket: { destroyed: false },
      send(frame: any) {
        if (frame && frame.type === 'welcome') {
          welcomeCount++;
        }
      },
      close() {},
      onMessage(cb: any) { msgCbDup = cb; },
      onClose() {},
    };
    sm.handleConnect(sockDuplicate as any, 'session-dup', { tokenSecret: secureSecret });
    await msgCbDup({ type: 'auth', v: 1, token: tokenA });
    msgCbDup({ type: 'hello', v: 1, device: 'dev-a', projects: [projTenantA] });
    msgCbDup({ type: 'hello', v: 1, device: 'dev-a', projects: [projTenantA] });
    assert.strictEqual(welcomeCount, 1, 'Duplicate welcome frames must be prevented per connection');

    // 5. Empty-Scope Denial
    let welcomeEmpty: any = null;
    let msgCbEmpty: any = null;
    const sockEmpty = {
      socket: { destroyed: false },
      send(frame: any) {
        if (frame && frame.type === 'welcome') {
          welcomeEmpty = frame;
        }
      },
      close() {},
      onMessage(cb: any) { msgCbEmpty = cb; },
      onClose() {},
    };
    sm.handleConnect(sockEmpty as any, 'session-empty', { tokenSecret: secureSecret });
    await msgCbEmpty({ type: 'auth', v: 1, token: tokenA });
    msgCbEmpty({ type: 'hello', v: 1, device: 'dev-a', projects: [] });

    assert.ok(welcomeEmpty);
    assert.ok(welcomeEmpty.authEnvelope);
    assert.strictEqual(welcomeEmpty.projects.length, 0);

    const registryEmpty = new ToolRegistry();
    registryEmpty.bindSession(welcomeEmpty.session, welcomeEmpty.authEnvelope, secureSecret);

    let threwEmptyDenial = false;
    try {
      await registryEmpty.execute('read_files', { project: projTenantA.id, path: 'fileA.ts' }, welcomeEmpty.session);
    } catch (err: any) {
      threwEmptyDenial = true;
      assert.ok(/not_allowed|no authorized workspaces/i.test(err?.message));
    }
    assert.strictEqual(threwEmptyDenial, true, 'Tool execution with empty scope must fail closed');

  } finally {
    (vscode.workspace as any).workspaceFolders = origFolders;
    try { fs.rmSync(tmpA, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpB, { recursive: true, force: true }); } catch {}
  }
});
