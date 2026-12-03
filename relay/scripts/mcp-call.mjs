#!/usr/bin/env node

import http from 'node:http';

const endpoint = process.env.RELAY_URL || 'http://127.0.0.1:8787/mcp';

async function sendJsonRpc(payload) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    const data = JSON.stringify(payload);

    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          'MCP-Protocol-Version': '2024-11-05',
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: body ? JSON.parse(body) : null,
            });
          } catch (e) {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: body,
            });
          }
        });
      }
    );

    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function main() {
  const args = process.argv.slice(2);
  const method = args[0] || 'tools/list';
  const toolName = args[1];
  const rawParams = args[2];

  console.log(`Connecting to CodeBridge relay at ${endpoint}...`);

  // 1. Initialize
  const initRes = await sendJsonRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mcp-call-cli', version: '1.0.0' },
    },
  });
  console.log('--- Initialize Response ---');
  console.log(JSON.stringify(initRes.body, null, 2));

  // 2. Initialized notification
  await sendJsonRpc({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });

  // 3. Requested method
  let rpcParams = {};
  if (method === 'tools/call') {
    let toolArgs = {};
    if (rawParams) {
      try {
        toolArgs = JSON.parse(rawParams);
      } catch {
        toolArgs = { text: rawParams };
      }
    }
    rpcParams = {
      name: toolName || 'echo',
      arguments: toolArgs,
    };
  } else if (method === 'tools/list') {
    rpcParams = {};
  } else {
    try {
      if (rawParams) rpcParams = JSON.parse(rawParams);
    } catch {}
  }

  console.log(`--- Calling ${method} ---`);
  const callRes = await sendJsonRpc({
    jsonrpc: '2.0',
    id: 2,
    method: method,
    params: rpcParams,
  });

  console.log(JSON.stringify(callRes.body, null, 2));
}

main().catch((err) => {
  console.error('Error in mcp-call:', err);
  process.exit(1);
});
