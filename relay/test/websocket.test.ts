import test from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { createServer, StubPorts } from '../src/adapters/node/server.js';
import { handleWebSocketUpgrade } from '../src/adapters/node/websocket.js';

function sendMaskedWsText(socket: net.Socket, obj: object) {
  const json = JSON.stringify(obj);
  const payload = Buffer.from(json, 'utf8');
  const mask = crypto.randomBytes(4);
  const header = Buffer.alloc(2);
  header[0] = 0x81;
  header[1] = 0x80 | payload.length;
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i]! ^ mask[i % 4]!;
  }
  socket.write(Buffer.concat([header, mask, masked]));
}

test('WebSocket Server and Upgrade Tests', async (t) => {
  const ports = new StubPorts();
  ports.config.devMode = '1';
  ports.config.devDeviceKey = 'dev-secret-key';
  const server = createServer(ports, 0);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  const port = address.port;

  await t.test('WebSocket upgrade with valid request succeeds', async () => {
    await new Promise<void>((resolve, reject) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        client.write([
          'GET /connect?deviceKey=dev-secret-key HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n'));
      });

      let dataReceived = '';
      client.on('data', (chunk) => {
        dataReceived += chunk.toString();
        if (dataReceived.includes('101 Switching Protocols')) {
          client.end();
          resolve();
        }
      });
      client.on('error', reject);
    });
  });

  await t.test('WebSocket upgrade with invalid device key returns 401', async () => {
    process.env['DEV_DEVICE_KEY'] = 'correct-key';
    ports.config.devDeviceKey = 'correct-key';

    await new Promise<void>((resolve, reject) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        client.write([
          'GET /connect?deviceKey=wrong-key HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n'));
      });

      let dataReceived = '';
      client.on('data', (chunk) => {
        dataReceived += chunk.toString();
        if (dataReceived.includes('401 Unauthorized')) {
          client.end();
          resolve();
        }
      });
      client.on('error', reject);
    });
    delete process.env['DEV_DEVICE_KEY'];
  });

  await t.test('First-message authentication: valid auth frame succeeds and sends welcome', async () => {
    ports.config.devDeviceKey = 'first-msg-key';
    await new Promise<void>((resolve, reject) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        client.write([
          'GET /connect HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n'));
      });

      let upgraded = false;
      let dataBuffer = Buffer.alloc(0);

      client.on('data', (chunk) => {
        dataBuffer = Buffer.concat([dataBuffer, chunk]);
        if (!upgraded) {
          const idx = dataBuffer.indexOf('\r\n\r\n');
          if (idx !== -1) {
            upgraded = true;
            dataBuffer = dataBuffer.subarray(idx + 4);
            sendMaskedWsText(client, { type: 'auth', v: 1, deviceKey: 'first-msg-key' });
          }
        } else {
          if (dataBuffer.length > 0 && dataBuffer.toString().includes('welcome')) {
            client.end();
            resolve();
          }
        }
      });
      client.on('error', reject);
    });
  });

  await t.test('First-message authentication: invalid auth frame closes connection', async () => {
    ports.config.devDeviceKey = 'first-msg-key';
    await new Promise<void>((resolve, reject) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        client.write([
          'GET /connect HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n'));
      });

      let upgraded = false;
      let dataBuffer = Buffer.alloc(0);

      client.on('data', (chunk) => {
        dataBuffer = Buffer.concat([dataBuffer, chunk]);
        if (!upgraded) {
          const idx = dataBuffer.indexOf('\r\n\r\n');
          if (idx !== -1) {
            upgraded = true;
            dataBuffer = dataBuffer.subarray(idx + 4);
            sendMaskedWsText(client, { type: 'auth', v: 1, deviceKey: 'wrong-key' });
          }
        }
      });

      client.on('close', () => {
        resolve();
      });
      client.on('error', reject);
    });
  });

  await t.test('Unauthenticated operation: sending non-auth frame first closes connection', async () => {
    ports.config.devDeviceKey = 'first-msg-key';
    await new Promise<void>((resolve, reject) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        client.write([
          'GET /connect HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n'));
      });

      let upgraded = false;
      let dataBuffer = Buffer.alloc(0);

      client.on('data', (chunk) => {
        dataBuffer = Buffer.concat([dataBuffer, chunk]);
        if (!upgraded) {
          const idx = dataBuffer.indexOf('\r\n\r\n');
          if (idx !== -1) {
            upgraded = true;
            dataBuffer = dataBuffer.subarray(idx + 4);
            sendMaskedWsText(client, { type: 'hello', v: 1, device: 'laptop-1', extVersion: '1.0.0', projects: [] });
          }
        }
      });

      client.on('close', () => {
        resolve();
      });
      client.on('error', reject);
    });
  });

  await new Promise<void>((resolve) => server.close(() => resolve()));
});
