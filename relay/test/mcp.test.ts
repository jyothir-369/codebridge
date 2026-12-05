import test from 'node:test';
import assert from 'node:assert';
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
});
