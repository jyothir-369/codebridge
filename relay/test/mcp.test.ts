import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { handle } from '../src/core/router.js';
import { StubPorts } from '../src/adapters/node/server.js';
import { signToken } from '../src/auth/tokens.js';

test('Phase 2 MCP Relay Tests', async (t) => {
  const ports = new StubPorts();
  ports.config.devMode = '1';
  ports.config.tokenSecret = 'default-token-secret-change-me';
  const baseUrl = 'http://127.0.0.1:8787';

  const token = await signToken(
    {
      sub: 'owner',
      aud: `${baseUrl}/mcp`,
      client: 'test-client',
      scope: 'mcp',
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    ports.config.tokenSecret || 'default-token-secret-change-me'
  );
  const authHeaders = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  };

  await t.test('GET /health returns 200 ok with online status', async () => {
    const req = new Request(`${baseUrl}/health`, { method: 'GET' });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 200);
    const body = await res.json() as any;
    assert.strictEqual(body.status, 'ok');
    assert.strictEqual(typeof body.online, 'boolean');
  });

  await t.test('GET /mcp returns 405 Method Not Allowed', async () => {
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}` },
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 405);
  });

  await t.test('POST /mcp with malformed JSON returns -32700 parse error', async () => {
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: 'not-valid-json',
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 200);
    const body = await res.json() as any;
    assert.strictEqual(body.jsonrpc, '2.0');
    assert.ok(body.error);
    assert.strictEqual(body.error.code, -32700);
  });

  await t.test('POST /mcp with body exceeding 64KB returns 413', async () => {
    const hugeString = 'a'.repeat(70 * 1024);
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { data: hugeString } }),
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 413);
  });

  await t.test('initialize returns server info and instructions', async () => {
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 200);
    const body = await res.json() as any;
    assert.strictEqual(body.jsonrpc, '2.0');
    assert.strictEqual(body.id, 1);
    assert.strictEqual(body.result.protocolVersion, '2024-11-05');
    assert.strictEqual(body.result.serverInfo.name, 'codebridge');
    assert.ok(body.result.instructions);
    assert.ok(body.result.capabilities.tools);
  });

  await t.test('notifications/initialized returns 202 Accepted', async () => {
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 202);
  });


  await t.test('ping returns empty result', async () => {
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'ping',
      }),
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 200);
    const body = await res.json() as any;
    assert.deepStrictEqual(body.result, {});
  });

  await t.test('tools/list returns list of available tools', async () => {
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
      }),
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 200);
    const body = await res.json() as any;
    assert.ok(Array.isArray(body.result.tools));
    assert.ok(body.result.tools.length >= 2);
    assert.strictEqual(body.result.tools[0].name, 'echo');
  });

  await t.test('tools/call echo succeeds and returns text content', async () => {
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: { text: 'Hello CodeBridge Phase 2' },
        },
      }),
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 200);
    const body = await res.json() as any;
    assert.ok(body.result.content);
    assert.strictEqual(body.result.content[0].type, 'text');
    assert.strictEqual(body.result.content[0].text, 'Hello CodeBridge Phase 2');
  });

  await t.test('tools/call unknown tool returns isError result', async () => {
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'nonexistent_tool',
          arguments: {},
        },
      }),
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 200);
    const body = await res.json() as any;
    assert.strictEqual(body.result.isError, true);
    assert.ok(body.result.content[0].text.includes('unknown_tool'));
  });

  await t.test('unknown method returns -32601 method not found error', async () => {
    const req = new Request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'unknown/method',
      }),
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 200);
    const body = await res.json() as any;
    assert.ok(body.error);
    assert.strictEqual(body.error.code, -32601);
  });

  await t.test('F-01 End-to-End: Separately signed Alice and Bob JWTs through real relay /mcp route and verified guard into actual ToolRegistry via connected session forwarding adapter', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-e2e-f01-connected-'));
    const origFolders = (vscode as any).workspace?.workspaceFolders;
    const origProjectRoot = ports.projectRoot;
    const { createApprovalRequest, loadPendingApprovals, saveApprovalConfig } = await import('../../extension/dist/tools/approval.js');
    const { ToolRegistry } = await import('../../extension/dist/tools/registry.js');

    let mockConn: any;

    try {
      saveApprovalConfig(tmpDir, {
        defaultRequiresApproval: true,
        approvers: ['admin'],
        rules: [],
      });
      const genuineReq = createApprovalRequest(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client-owner');
      assert.strictEqual(genuineReq.status, 'pending');

      (vscode.workspace as any).workspaceFolders = [{ name: 'proj', uri: { fsPath: tmpDir } }];
      ports.projectRoot = tmpDir;

      // Set up connected session via SessionManager with a mock WebSocket connection forwarding to actual ToolRegistry via registry.execute()
      let messageCallback: ((f: any) => void) | undefined;
      let closeCallback: (() => void) | undefined;
      const registry = new ToolRegistry();
      const forwardedPrincipals: string[] = [];

      mockConn = {
        socket: { destroyed: false } as any,
        send(frame: any) {
          if (frame.type === 'call') {
            if (frame.client) {
              forwardedPrincipals.push(frame.client);
            }
            (async () => {
              try {
                const result = await registry.execute(frame.tool, frame.args, frame.client);
                messageCallback?.({
                  type: 'result',
                  v: 1,
                  id: frame.id,
                  ok: true,
                  data: result,
                });
              } catch (err: any) {
                messageCallback?.({
                  type: 'error',
                  v: 1,
                  id: frame.id,
                  code: 'not_allowed',
                  message: err?.message || String(err),
                });
              }
            })();
          }
        },
        close(reason?: string) {
          mockConn.socket.destroyed = true;
          closeCallback?.();
        },
        onMessage(cb: any) {
          messageCallback = cb;
        },
        onClose(cb: any) {
          closeCallback = cb;
        },
      };

      ports.sessionManager.handleConnect(mockConn, 'sess-test', ports.config, true);
      assert.strictEqual(ports.isOnline(), true);

      const aliceToken = await signToken({
        sub: 'client-alice',
        aud: `${baseUrl}/mcp`,
        client: 'client-alice',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }, ports.config.tokenSecret!);

      const bobToken = await signToken({
        sub: 'client-bob',
        aud: `${baseUrl}/mcp`,
        client: 'client-bob',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }, ports.config.tokenSecret!);

      const invalidToken = await signToken({
        aud: `${baseUrl}/mcp`,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }, ports.config.tokenSecret!);

      // 1. Send Alice JWT through real relay /mcp route into ToolRegistry via registry.execute()
      const aliceReq = new Request(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'resolve_approval',
            arguments: {
              requestId: genuineReq.id,
              decision: 'approved',
            },
          },
        }),
      });
      const aliceRes = await handle(aliceReq, ports);
      assert.strictEqual(aliceRes.status, 200);
      const aliceBody = await aliceRes.json() as any;
      assert.strictEqual(aliceBody.result.isError, true);
      assert.ok(aliceBody.result.content[0].text.includes("Approver 'client-alice' is not authorized by the allowlist"));
      assert.ok(forwardedPrincipals.includes('client-alice'));

      // Exercise ToolRegistry.execute() directly with Alice principal
      await assert.rejects(async () => {
        await registry.execute('resolve_approval', { requestId: genuineReq.id, decision: 'approved' }, 'client-alice');
      }, /Approver 'client-alice' is not authorized by the allowlist/);

      // 2. Send Bob JWT through real relay /mcp route into ToolRegistry via registry.execute()
      const bobReq = new Request(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${bobToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'resolve_approval',
            arguments: {
              requestId: genuineReq.id,
              decision: 'approved',
            },
          },
        }),
      });
      const bobRes = await handle(bobReq, ports);
      assert.strictEqual(bobRes.status, 200);
      const bobBody = await bobRes.json() as any;
      assert.strictEqual(bobBody.result.isError, true);
      assert.ok(bobBody.result.content[0].text.includes("Approver 'client-bob' is not authorized by the allowlist"));
      assert.ok(forwardedPrincipals.includes('client-bob'));

      // Exercise ToolRegistry.execute() directly with Bob principal
      await assert.rejects(async () => {
        await registry.execute('resolve_approval', { requestId: genuineReq.id, decision: 'approved' }, 'client-bob');
      }, /Approver 'client-bob' is not authorized by the allowlist/);

      // 3. Assert approval remains pending
      const pendingReqs = loadPendingApprovals(tmpDir);
      const found = pendingReqs.find((r: any) => r.id === genuineReq.id);
      assert.ok(found);
      assert.strictEqual(found.status, 'pending');

      // 4. Test spoofed identity arguments rejected via /mcp
      const spoofReq = new Request(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'resolve_approval',
            arguments: {
              requestId: genuineReq.id,
              decision: 'approved',
              decidedBy: 'admin',
              clientInfo: { name: 'admin' },
            },
          },
        }),
      });
      const spoofRes = await handle(spoofReq, ports);
      assert.strictEqual(spoofRes.status, 200);
      const spoofBody = await spoofRes.json() as any;
      assert.strictEqual(spoofBody.result.isError, true);
      assert.ok(spoofBody.result.content[0].text.includes('Caller-controlled identity claims') || spoofBody.result.content[0].text.includes('not_allowed'));

      // 5. Expand malformed JWT tests covering arrays, booleans, numbers, objects, empty/whitespace strings, null claims, and missing identities for client and sub claims, including mixed claims
      const malformedClaimsList = [
        { client: 123 },
        { client: 0 },
        { client: {} },
        { client: [] },
        { client: true },
        { client: false },
        { client: '' },
        { client: '   ' },
        { client: '\t\n ' },
        { client: null },
        { sub: 456 },
        { sub: {} },
        { sub: [] },
        { sub: true },
        { sub: '' },
        { sub: '   ' },
        { sub: null },
        { client: '', sub: '' },
        { client: null, sub: null },
        { client: 123, sub: 456 },
        // Mixed JWT claim tests: malformed client with valid sub, and valid client with malformed sub
        { client: 123, sub: 'valid-sub' },
        { client: '', sub: 'valid-sub' },
        { client: '   ', sub: 'valid-sub' },
        { client: null, sub: 'valid-sub' },
        { client: 'valid-client', sub: 456 },
        { client: 'valid-client', sub: '' },
        { client: 'valid-client', sub: '   ' },
        { client: 'valid-client', sub: null },
        { }, // missing both
      ];

      for (const claimsData of malformedClaimsList) {
        const mToken = await signToken({
          ...claimsData,
          aud: `${baseUrl}/mcp`,
          exp: Math.floor(Date.now() / 1000) + 3600,
        }, ports.config.tokenSecret!);

        const mReq = new Request(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${mToken}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 13,
            method: 'tools/call',
            params: { name: 'ping', arguments: {} },
          }),
        });
        const mRes = await handle(mReq, ports);
        assert.strictEqual(mRes.status, 401);
        const mBody = await mRes.json() as any;
        assert.strictEqual(mBody.error, 'invalid_token');
      }

    } finally {
      if (origFolders !== undefined) {
        (vscode.workspace as any).workspaceFolders = origFolders;
      } else {
        delete (vscode.workspace as any).workspaceFolders;
      }
      if (origProjectRoot !== undefined) {
        ports.projectRoot = origProjectRoot;
      } else {
        delete ports.projectRoot;
      }
      if (mockConn) {
        try {
          mockConn.close();
        } catch {}
      }
      assert.strictEqual(ports.isOnline(), false, 'Session must be disconnected after cleanup');
      const forwardRes = await ports.sessionManager.forward({
        type: 'call',
        v: 1,
        id: 'test-offline-forward',
        tool: 'echo',
        args: { text: 'test' },
        client: 'client-alice',
        deadlineMs: 1000,
      });
      assert.strictEqual(forwardRes.type, 'error');
      assert.strictEqual((forwardRes as any).code, 'offline');
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
});
