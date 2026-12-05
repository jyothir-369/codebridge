import http from 'node:http';
import https from 'node:https';

const baseUrl = process.argv[2] || 'http://localhost:8787';

console.log(`Checking relay at ${baseUrl}...`);

let passed = true;

function request(urlStr, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: data,
        });
      });
    });
    req.on('error', reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.log(`FAIL: ${name} — ${err.message}`);
    passed = false;
  }
}

async function run() {
  // 1. /health
  await check('/health endpoint', async () => {
    const res = await request(`${baseUrl}/health`);
    if (res.status !== 200) {
      throw new Error(`Expected status 200, got ${res.status}`);
    }
    const data = JSON.parse(res.body);
    if (!data || data.status !== 'ok') {
      throw new Error(`Expected {status: 'ok'}, got ${res.body}`);
    }
  });

  // 2. /.well-known/oauth-protected-resource
  await check('/.well-known/oauth-protected-resource document', async () => {
    const res = await request(`${baseUrl}/.well-known/oauth-protected-resource`);
    if (res.status !== 200) {
      throw new Error(`Expected status 200, got ${res.status}`);
    }
    const data = JSON.parse(res.body);
    if (!data.resource || !data.authorization_servers) {
      throw new Error(`Missing resource or authorization_servers in response`);
    }
  });

  // 3. /.well-known/oauth-authorization-server
  await check('/.well-known/oauth-authorization-server document', async () => {
    const res = await request(`${baseUrl}/.well-known/oauth-authorization-server`);
    if (res.status !== 200) {
      throw new Error(`Expected status 200, got ${res.status}`);
    }
    const data = JSON.parse(res.body);
    if (!data.issuer || !data.authorization_endpoint || !data.token_endpoint) {
      throw new Error(`Missing issuer, authorization_endpoint, or token_endpoint in response`);
    }
  });

  // 4. /mcp without token → 401 with WWW-Authenticate
  await check('/mcp without token (401 + WWW-Authenticate)', async () => {
    const res = await request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    if (res.status !== 401) {
      throw new Error(`Expected status 401, got ${res.status}`);
    }
    const authHeader = res.headers['www-authenticate'] || '';
    if (!authHeader.toLowerCase().includes('bearer')) {
      throw new Error(`Expected WWW-Authenticate header with Bearer, got "${authHeader}"`);
    }
  });

  if (!passed) {
    console.error('\nSome checks failed.');
    process.exit(1);
  } else {
    console.log('\nAll relay checks passed successfully!');
    process.exit(0);
  }
}

run();
