import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { handle } from '../src/core/router.js';
import { NodePorts } from '../src/adapters/node/server.js';
import { signToken, hashPassphrase, verifyPassphrase, base64UrlEncode } from '../src/auth/tokens.js';

test('Phase 7: Full OAuth flow and security rejection tests', async () => {
  const ports = new NodePorts();
  ports.config.tokenSecret = 'test-secret-123';
  ports.config.ownerPassHash = await hashPassphrase('secret123');
  ports.config.allowedRedirectHosts = ['localhost', '127.0.0.1', 'example.com'];
  ports.config.devMode = '1';

  const baseUrl = 'http://127.0.0.1:8787';

  // 1. Discovery endpoints
  const discRes = await handle(new Request(`${baseUrl}/.well-known/oauth-protected-resource`), ports);
  assert.strictEqual(discRes.status, 200);
  const discJson = await discRes.json() as any;
  assert.strictEqual(discJson.resource, `${baseUrl}/mcp`);

  const serverDiscRes = await handle(new Request(`${baseUrl}/.well-known/oauth-authorization-server`), ports);
  assert.strictEqual(serverDiscRes.status, 200);
  const serverJson = await serverDiscRes.json() as any;
  assert.strictEqual(serverJson.token_endpoint, `${baseUrl}/token`);

  // 2. Client Registration (POST /register)
  const regReq = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test AI Client',
      redirect_uris: [`${baseUrl}/callback`],
    }),
  });
  const regRes = await handle(regReq, ports);
  assert.strictEqual(regRes.status, 201);
  const regJson = await regRes.json() as any;
  assert.ok(regJson.client_id);
  const clientId = regJson.client_id;

  // Rejection: Invalid redirect_uri host not allowed
  const badRegReq = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Malicious Client',
      redirect_uris: ['https://evil.com/callback'],
    }),
  });
  const badRegRes = await handle(badRegReq, ports);
  assert.strictEqual(badRegRes.status, 400);

  // 3. Authorize GET (renders login if not logged in)
  const verifier = 'dBjftJeZ4CVP-mWj2KzOqhySRYXeyVWBkiN_fcCvTuY';
  const digest = crypto.createHash('sha256').update(verifier).digest();
  const challenge = base64UrlEncode(digest);

  const authGetUrl = `${baseUrl}/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(`${baseUrl}/callback`)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=xyz123`;
  const authGetRes = await handle(new Request(authGetUrl), ports);
  assert.strictEqual(authGetRes.status, 200);
  const loginHtml = await authGetRes.text();
  assert.ok(loginHtml.includes('CodeBridge Authentication'));

  // 4. Authorize POST Login (with wrong password -> 401)
  const loginPostReq = new Request(`${baseUrl}/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'action=login&passphrase=wrongpassword',
  });
  const loginPostRes = await handle(loginPostReq, ports);
  assert.strictEqual(loginPostRes.status, 401);

  // Authorize POST Login (with correct password -> sets cookie and redirects)
  const successLoginReq = new Request(`${baseUrl}/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Referer': authGetUrl,
    },
    body: 'action=login&passphrase=secret123',
  });
  const successLoginRes = await handle(successLoginReq, ports);
  assert.strictEqual(successLoginRes.status, 302);
  const setCookie = successLoginRes.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('codebridge_session='));
  const sessionCookie = setCookie.split(';')[0];

  // 5. Authorize GET again (now logged in -> renders consent page)
  const authGetLoggedRes = await handle(new Request(authGetUrl, {
    headers: { 'Cookie': sessionCookie as string },
  }), ports);
  assert.strictEqual(authGetLoggedRes.status, 200);
  const consentHtml = await authGetLoggedRes.text();
  assert.ok(consentHtml.includes('Authorize Application'));

  // 6. Authorize POST Consent (allows -> redirects with auth code)
  const consentPostReq = new Request(`${baseUrl}/authorize`, {
    method: 'POST',
    headers: { 'Cookie': sessionCookie as string, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `action=consent&consent=allow&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(`${baseUrl}/callback`)}&code_challenge=${challenge}&state=xyz123`,
  });
  const consentPostRes = await handle(consentPostReq, ports);
  assert.strictEqual(consentPostRes.status, 302);
  const location = consentPostRes.headers.get('location') || '';
  assert.ok(location.includes('code='));
  assert.ok(location.includes('state=xyz123'));

  const urlObj = new URL(location);
  const authCode = urlObj.searchParams.get('code') || '';
  assert.ok(authCode);

  // 7. Token Exchange (POST /token with authorization_code and correct PKCE verifier)
  const tokenReq = new Request(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=authorization_code&client_id=${encodeURIComponent(clientId)}&code=${encodeURIComponent(authCode)}&code_verifier=${verifier}&redirect_uri=${encodeURIComponent(`${baseUrl}/callback`)}`,
  });
  const tokenRes = await handle(tokenReq, ports);
  assert.strictEqual(tokenRes.status, 200);
  const tokenJson = await tokenRes.json() as any;
  assert.ok(tokenJson.access_token);
  assert.ok(tokenJson.refresh_token);
  const accessToken = tokenJson.access_token;
  const refreshToken = tokenJson.refresh_token;

  // Rejection: Reused code should be rejected
  const reusedTokenReq = new Request(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=authorization_code&client_id=${encodeURIComponent(clientId)}&code=${encodeURIComponent(authCode)}&code_verifier=${verifier}&redirect_uri=${encodeURIComponent(`${baseUrl}/callback`)}`,
  });
  const reusedTokenRes = await handle(reusedTokenReq, ports);
  assert.strictEqual(reusedTokenRes.status, 400);

  // Rejection: PKCE verifier mismatch should be rejected
  // (Generate a fresh code first or test with bad verifier)
  // Let's test calling /mcp with access token
  const mcpReq = new Request(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0' } },
    }),
  });
  const mcpRes = await handle(mcpReq, ports);
  assert.strictEqual(mcpRes.status, 200);

  // Rejection: /mcp without token returns 401 with WWW-Authenticate
  const unauthMcpReq = new Request(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
  });
  const unauthMcpRes = await handle(unauthMcpReq, ports);
  assert.strictEqual(unauthMcpRes.status, 401);
  assert.ok(unauthMcpRes.headers.get('www-authenticate')?.includes('resource_metadata'));

  // Rejection: Wrong audience token
  const badAudToken = await signToken({ sub: 'owner', aud: 'https://wrong-audience.com/mcp', exp: Math.floor(Date.now()/1000)+3600 }, ports.config.tokenSecret);
  const wrongAudReq = new Request(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${badAudToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
  });
  const wrongAudRes = await handle(wrongAudReq, ports);
  assert.strictEqual(wrongAudRes.status, 401);

  // 8. Refresh Token grant
  const refreshReq = new Request(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`,
  });
  const refreshRes = await handle(refreshReq, ports);
  assert.strictEqual(refreshRes.status, 200);
  const refreshJson = await refreshRes.json() as any;
  assert.ok(refreshJson.access_token);
});

test('Login lockout expires after 15 minutes', async () => {
  const ports = new NodePorts();
  ports.config.tokenSecret = 'test-secret-123';
  ports.config.ownerPassHash = await hashPassphrase('secret123');
  ports.config.devMode = undefined;

  let currentTime = 1_800_000_000_000;
  ports.now = () => currentTime;

  const login = (passphrase: string) => handle(
    new Request('http://127.0.0.1:8787/authorize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '192.0.2.55',
      },
      body: new URLSearchParams({
        action: 'login',
        passphrase,
      }).toString(),
    }),
    ports,
  );

  // Five incorrect attempts are accepted as failures.
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await login('wrong-password');
    assert.strictEqual(response.status, 401);
  }

  // The next attempt is blocked.
  const blocked = await login('secret123');
  assert.strictEqual(blocked.status, 429);

  // After the 15-minute window, the correct password works.
  currentTime += 15 * 60 * 1000;

  const recovered = await login('secret123');
  assert.strictEqual(recovered.status, 302);
  assert.ok(recovered.headers.get('set-cookie')?.includes('codebridge_session='));

  // Successful login clears the counter.
  const nextFailure = await login('wrong-password');
  assert.strictEqual(nextFailure.status, 401);
});
test('Fail closed on missing secrets without DEV_MODE', async () => {
  const ports = new NodePorts();
  ports.config.tokenSecret = undefined;
  ports.config.ownerPassHash = undefined;
  ports.config.deviceKeyHash = undefined;
  ports.config.devMode = undefined;

  const baseUrl = 'http://127.0.0.1:8787';

  // 1. Missing TOKEN_SECRET -> 503 on /mcp
  const mcpReq = new Request(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  const mcpRes = await handle(mcpReq, ports);
  assert.strictEqual(mcpRes.status, 503);

  // 2. Missing OWNER_PASS_HASH -> 503 on POST /authorize (login with 'admin')
  const loginReq = new Request(`${baseUrl}/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'action=login&passphrase=admin',
  });
  const loginRes = await handle(loginReq, ports);
  assert.strictEqual(loginRes.status, 503);
});

test('Redirect restrictions: loopback always allowed, https only for ALLOWED_REDIRECT_HOSTS, reject others', async () => {
  const ports = new NodePorts();
  ports.config.tokenSecret = 'test-secret-123';
  ports.config.allowedRedirectHosts = ['claude.ai'];
  ports.config.devMode = undefined; // Production mode

  const baseUrl = 'http://127.0.0.1:8787';

  // 1. Loopback http://localhost and http://127.0.0.1 always allowed (even in production)
  const loopbackReq1 = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Loopback Client 1',
      redirect_uris: ['http://localhost:3000/callback'],
    }),
  });
  const loopbackRes1 = await handle(loopbackReq1, ports);
  assert.strictEqual(loopbackRes1.status, 201);

  const loopbackReq2 = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Loopback Client 2',
      redirect_uris: ['http://127.0.0.1:8080/callback'],
    }),
  });
  const loopbackRes2 = await handle(loopbackReq2, ports);
  assert.strictEqual(loopbackRes2.status, 201);

  // 2. ALLOWED_REDIRECT_HOSTS requires https: (http://claude.ai rejected)
  const httpAllowedReq = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Bad Protocol Client',
      redirect_uris: ['http://claude.ai/callback'],
    }),
  });
  const httpAllowedRes = await handle(httpAllowedReq, ports);
  assert.strictEqual(httpAllowedRes.status, 400);

  // 3. ALLOWED_REDIRECT_HOSTS with https: accepted
  const httpsAllowedReq = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Good Protocol Client',
      redirect_uris: ['https://claude.ai/callback'],
    }),
  });
  const httpsAllowedRes = await handle(httpsAllowedReq, ports);
  assert.strictEqual(httpsAllowedRes.status, 201);

  // 4. Everything else rejected (e.g. evil.com)
  const evilReq = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Evil Client',
      redirect_uris: ['https://evil.com/callback'],
    }),
  });
  const evilRes = await handle(evilReq, ports);
  assert.strictEqual(evilRes.status, 400);

  // Passphrase hashing with 10,000 iterations
  const pass = 'secret32charpassphrase1234567890ab';
  const hashed = await hashPassphrase(pass, undefined, 10000);
  assert.ok(hashed.includes(':10000:'));
  const valid = await verifyPassphrase(pass, hashed);
  assert.strictEqual(valid, true);
  const invalid = await verifyPassphrase('wrongpass', hashed);
  assert.strictEqual(invalid, false);

  // crypto.randomUUID IDs
  const id = ports.randomId('client-');
  assert.ok(id.startsWith('client-'));
  assert.strictEqual(id.length, 7 + 36);
});

test('Redirect strict checks: reject localhost.evil.com, 127.0.0.1.evil.com, claude.ai.evil.com, http://claude.ai', async () => {
  const ports = new NodePorts();
  ports.config.tokenSecret = 'test-secret-123';
  ports.config.allowedRedirectHosts = ['claude.ai'];

  const baseUrl = 'http://127.0.0.1:8787';

  const badUris = [
    'http://localhost.evil.com/cb',
    'http://127.0.0.1.evil.com/cb',
    'https://claude.ai.evil.com/cb',
    'http://claude.ai/cb',
  ];

  for (const uri of badUris) {
    const req = new Request(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Malicious Client',
        redirect_uris: [uri],
      }),
    });
    const res = await handle(req, ports);
    assert.strictEqual(res.status, 400, `Expected 400 for redirect_uri: ${uri}`);
  }
});

import { resolveApprovalRequest as resolveRelayApproval, createApprovalRequest as createRelayApproval, loadPendingApprovals as loadRelayPending, saveApprovalConfig as saveRelayConfig } from '../src/core/approval.js';

test('Storage errors fail closed', async () => {
  const ports = new NodePorts();
  ports.config.tokenSecret = 'test-secret-123';
  ports.config.ownerPassHash = await hashPassphrase('secret123');

  // Override store.get to throw an error (simulating database failure)
  ports.store = {
    get: () => { throw new Error('Storage failure'); },
    set: () => {},
    delete: () => {},
  };

  const baseUrl = 'http://127.0.0.1:8787';

  // Login attempt when store.get fails should throw / fail closed
  const loginPostReq = new Request(`${baseUrl}/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'action=login&passphrase=secret123',
  });

  await assert.rejects(async () => {
    await handle(loginPostReq, ports);
  }, /Storage failure/);
});

test('F-01: Shared relay approval function rejects omitted, empty, whitespace, and mismatched resolverClient and leaves status pending', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-relay-f01-'));
  try {
    saveRelayConfig(tmpDir, {
      defaultRequiresApproval: true,
      approvers: ['admin'],
      rules: [],
    });

    const badClients = [undefined, '', '   ', 'unauthorized-client'];
    for (const badClient of badClients) {
      const req = createRelayApproval(tmpDir, 'execute_workflow', { task: 'test' }, 'client-user');
      assert.strictEqual(req.status, 'pending');

      assert.throws(() => {
        resolveRelayApproval(tmpDir, req.id, 'approved', 'admin', badClient as any);
      }, /not_allowed/i);

      const pending = loadRelayPending(tmpDir).find(r => r.id === req.id);
      assert.ok(pending);
      assert.strictEqual(pending.status, 'pending', `Relay status must remain pending when resolverClient is ${JSON.stringify(badClient)}`);
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('F-01: NodePorts.forward offline approval resolution fails closed on missing/empty/whitespace client identity and succeeds on valid admin client', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-relay-forward-'));
  try {
    saveRelayConfig(tmpDir, {
      defaultRequiresApproval: true,
      approvers: ['admin'],
      rules: [],
    });

    const ports = new NodePorts();
    ports.projectRoot = tmpDir;

    const invalidClientCases = [
      undefined,
      '',
      '   ',
    ];

    for (const invalidClient of invalidClientCases) {
      const req = createRelayApproval(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client-user');
      assert.strictEqual(req.status, 'pending');

      const callFrame = {
        type: 'call' as const,
        v: 1 as const,
        id: 'call-' + crypto.randomUUID(),
        tool: 'resolve_approval',
        args: {
          project: tmpDir,
          requestId: req.id,
          decision: 'approved' as const,
        },
        client: invalidClient as any,
        deadlineMs: Date.now() + 10000,
      };

      const res = await ports.forward(callFrame);
      assert.strictEqual(res.type, 'error');
      assert.strictEqual((res as any).code, 'not_allowed');
      assert.ok(/Client connection identity is mandatory|not_allowed/i.test((res as any).message));

      const pending = loadRelayPending(tmpDir).find(r => r.id === req.id);
      assert.ok(pending);
      assert.strictEqual(pending.status, 'pending', `Approval request must remain pending for client: ${JSON.stringify(invalidClient)}`);
      assert.strictEqual(pending.decidedBy, undefined);
      assert.strictEqual(pending.decidedAt, undefined);
    }

    // Case: client property genuinely absent (omitted entirely)
    const reqOmitted = createRelayApproval(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client-user');
    assert.strictEqual(reqOmitted.status, 'pending');

    const omittedCallFrame: any = {
      type: 'call',
      v: 1,
      id: 'call-' + crypto.randomUUID(),
      tool: 'resolve_approval',
      args: {
        project: tmpDir,
        requestId: reqOmitted.id,
        decision: 'approved',
      },
      deadlineMs: Date.now() + 10000,
    };
    assert.strictEqual(Object.prototype.hasOwnProperty.call(omittedCallFrame, 'client'), false);

    const omittedRes = await ports.forward(omittedCallFrame);
    assert.strictEqual(omittedRes.type, 'error');
    assert.strictEqual((omittedRes as any).code, 'not_allowed');
    assert.ok(/Client connection identity is mandatory|not_allowed/i.test((omittedRes as any).message));

    const pendingOmitted = loadRelayPending(tmpDir).find(r => r.id === reqOmitted.id);
    assert.ok(pendingOmitted);
    assert.strictEqual(pendingOmitted.status, 'pending');
    assert.strictEqual(pendingOmitted.decidedBy, undefined);
    assert.strictEqual(pendingOmitted.decidedAt, undefined);

    // Positive control: valid admin client identity successfully approves request
    const positiveReq = createRelayApproval(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client-user');
    assert.strictEqual(positiveReq.status, 'pending');

    const positiveCallFrame = {
      type: 'call' as const,
      v: 1 as const,
      id: 'call-' + crypto.randomUUID(),
      tool: 'resolve_approval',
      args: {
        project: tmpDir,
        requestId: positiveReq.id,
        decision: 'approved' as const,
      },
      client: 'admin',
      deadlineMs: Date.now() + 10000,
    };

    const positiveRes = await ports.forward(positiveCallFrame);
    assert.strictEqual(positiveRes.type, 'result');
    assert.strictEqual((positiveRes as any).ok, true);

    const approved = loadRelayPending(tmpDir).find(r => r.id === positiveReq.id);
    assert.ok(approved);
    assert.strictEqual(approved.status, 'approved');
    assert.strictEqual(approved.decidedBy, 'admin');
    assert.ok(approved.decidedAt);

  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
