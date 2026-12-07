import test from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import net from 'node:net';
import { createServer, StubPorts } from '../src/adapters/node/server.js';
import { handleWebSocketUpgrade } from '../src/adapters/node/websocket.js';

test('WebSocket Server and Upgrade Tests', async (t) => {
  const ports = new StubPorts();
  ports.config.devMode = '1';
  ports.config.devDeviceKey = 'dev-secret-key';
  const server = createServer(ports, 0); // random port

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  const port = address.port;

  await t.test('WebSocket upgrade with valid request succeeds', async () => {
    await new Promise<void>((resolve, reject) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        const req = [
          'GET /connect?deviceKey=dev-secret-key HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n');
        client.write(req);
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
        const req = [
          'GET /connect?deviceKey=wrong-key HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n');
        client.write(req);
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

  server.close();
});
