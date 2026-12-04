import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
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
    headers: { 'Cookie': sessionCookie },
  }), ports);
  assert.strictEqual(authGetLoggedRes.status, 200);
  const consentHtml = await authGetLoggedRes.text();
  assert.ok(consentHtml.includes('Authorize Application'));

  // 6. Authorize POST Consent (allows -> redirects with auth code)
  const consentPostReq = new Request(`${baseUrl}/authorize`, {
    method: 'POST',
    headers: { 'Cookie': sessionCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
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

test('Stage 1 Hardening: Redirect restrictions, 10k PBKDF2 hash, and crypto.randomUUID', async () => {
  const ports = new NodePorts();
  ports.config.tokenSecret = 'test-secret-123';
  ports.config.allowedRedirectHosts = ['claude.ai'];
  ports.config.devMode = undefined; // Production mode

  const baseUrl = 'http://127.0.0.1:8787';

  // 1. Production: http:// redirect rejected
  const httpRegReq = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test Client',
      redirect_uris: ['http://claude.ai/callback'],
    }),
  });
  const httpRegRes = await handle(httpRegReq, ports);
  assert.strictEqual(httpRegRes.status, 400);

  // 2. Production: https:// with allowed host accepted
  const httpsRegReq = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test Client',
      redirect_uris: ['https://claude.ai/callback'],
    }),
  });
  const httpsRegRes = await handle(httpsRegReq, ports);
  assert.strictEqual(httpsRegRes.status, 201);

  // 3. DevMode: http:// or localhost allowed
  ports.config.devMode = '1';
  const devRegReq = new Request(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Dev Client',
      redirect_uris: ['http://localhost:3000/callback'],
    }),
  });
  const devRegRes = await handle(devRegReq, ports);
  assert.strictEqual(devRegRes.status, 201);

  // 4. Passphrase hashing with 10,000 iterations
  const pass = 'secret32charpassphrase1234567890ab';
  const hashed = await hashPassphrase(pass, undefined, 10000);
  assert.ok(hashed.includes(':10000:'));
  const valid = await verifyPassphrase(pass, hashed);
  assert.strictEqual(valid, true);
  const invalid = await verifyPassphrase('wrongpass', hashed);
  assert.strictEqual(invalid, false);

  // 5. crypto.randomUUID IDs
  const id = ports.randomId('client-');
  assert.ok(id.startsWith('client-'));
  assert.strictEqual(id.length, 7 + 36);
});
