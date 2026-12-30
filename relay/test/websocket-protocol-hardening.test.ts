import test from 'node:test';
import assert from 'node:assert';
import net from 'node:net';
import crypto from 'node:crypto';
import { createServer, StubPorts } from '../src/adapters/node/server.js';
import { FRAME_MAX_BYTES } from '@codebridge/shared';

test('F-14: Strict Node WebSocket Protocol Validation', async (t) => {
  const ports = new StubPorts();
  ports.config.devMode = '1';
  ports.config.devDeviceKey = 'dev-secret';
  const server = createServer(ports, 0);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  const port = address.port;

  async function connectAndSendRaw(buildRawBytes: (mask: Buffer) => Buffer): Promise<boolean> {
    return new Promise((resolve) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        client.write([
          'GET /connect?deviceKey=dev-secret HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n'));
      });

      let upgraded = false;
      client.on('data', (chunk) => {
        if (!upgraded) {
          if (chunk.toString().includes('101 Switching Protocols')) {
            upgraded = true;
            const mask = crypto.randomBytes(4);
            const raw = buildRawBytes(mask);
            client.write(raw);
          }
        }
      });

      client.on('close', () => {
        resolve(false);
      });
      client.on('error', () => {
        resolve(false);
      });

      setTimeout(() => {
        client.destroy();
        resolve(true);
      }, 300);
    });
  }

  await t.test('1. Unmasked client frame is rejected', async () => {
    const survived = await connectAndSendRaw(() => {
      const payload = Buffer.from('{"type":"ping","v":1,"t":123}', 'utf8');
      const header = Buffer.from([0x81, payload.length]);
      return Buffer.concat([header, payload]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('2. Nonzero reserved bits are rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const payload = Buffer.from('{"type":"ping","v":1,"t":123}', 'utf8');
      const header = Buffer.from([0x91, 0x80 | payload.length]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([header, mask, masked]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('3. Invalid opcode is rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const payload = Buffer.from('hello', 'utf8');
      const header = Buffer.from([0x83, 0x80 | payload.length]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([header, mask, masked]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('4. Continuation without initial fragmented message is rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const payload = Buffer.from('continuation', 'utf8');
      const header = Buffer.from([0x80, 0x80 | payload.length]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([header, mask, masked]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('5. Nested or overlapping fragmentation is rejected', async () => {
    const survived = await new Promise<boolean>((resolve) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        client.write([
          'GET /connect?deviceKey=dev-secret HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n'));
      });

      let upgraded = false;
      client.on('data', (chunk) => {
        if (!upgraded && chunk.toString().includes('101 Switching Protocols')) {
          upgraded = true;
          const mask = crypto.randomBytes(4);
          const p1 = Buffer.from('part1', 'utf8');
          const h1 = Buffer.from([0x01, 0x80 | p1.length]);
          const m1 = Buffer.alloc(p1.length);
          for (let i = 0; i < p1.length; i++) m1[i] = p1[i]! ^ mask[i % 4]!;

          const p2 = Buffer.from('nested', 'utf8');
          const h2 = Buffer.from([0x01, 0x80 | p2.length]);
          const m2 = Buffer.alloc(p2.length);
          for (let i = 0; i < p2.length; i++) m2[i] = p2[i]! ^ mask[i % 4]!;

          client.write(Buffer.concat([h1, mask, m1, h2, mask, m2]));
        }
      });

      client.on('close', () => resolve(false));
      client.on('error', () => resolve(false));
      setTimeout(() => { client.destroy(); resolve(true); }, 300);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('6. Fragmented control frame is rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const payload = Buffer.from('ping', 'utf8');
      const header = Buffer.from([0x09, 0x80 | payload.length]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([header, mask, masked]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('7. Oversized control payload (>125 bytes) is rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const payload = crypto.randomBytes(126);
      const header = Buffer.from([0x89, 0x80 | 126]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([header, mask, masked]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('8. Oversized message is rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const hugeLen = FRAME_MAX_BYTES + 10;
      const header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(hugeLen), 2);
      return Buffer.concat([header, mask, crypto.randomBytes(4)]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('9. Invalid UTF-8 text is rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const payload = Buffer.from([0xff, 0xfe, 0xfd]);
      const header = Buffer.from([0x81, 0x80 | payload.length]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([header, mask, masked]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('10. Invalid close-frame payload (1-byte) is rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const payload = Buffer.from([0x03]);
      const header = Buffer.from([0x88, 0x80 | 1]);
      const masked = Buffer.alloc(1);
      masked[0] = payload[0]! ^ mask[0]!;
      return Buffer.concat([header, mask, masked]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('11. Valid fragmented text is accepted and decoded', async () => {
    const success = await new Promise<boolean>((resolve) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        client.write([
          'GET /connect?deviceKey=dev-secret HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n'));
      });

      let upgraded = false;
      client.on('data', (chunk) => {
        if (!upgraded && chunk.toString().includes('101 Switching Protocols')) {
          upgraded = true;
          const mask = crypto.randomBytes(4);
          const json1 = '{"type":"p';
          const p1 = Buffer.from(json1, 'utf8');
          const h1 = Buffer.from([0x01, 0x80 | p1.length]);
          const m1 = Buffer.alloc(p1.length);
          for (let i = 0; i < p1.length; i++) m1[i] = p1[i]! ^ mask[i % 4]!;

          const json2 = 'ing","v":1,"t":456}';
          const p2 = Buffer.from(json2, 'utf8');
          const h2 = Buffer.from([0x80, 0x80 | p2.length]);
          const m2 = Buffer.alloc(p2.length);
          for (let i = 0; i < p2.length; i++) m2[i] = p2[i]! ^ mask[i % 4]!;

          client.write(Buffer.concat([h1, mask, m1, h2, mask, m2]));
        } else if (upgraded && chunk.toString().includes('pong')) {
          client.end();
          resolve(true);
        }
      });

      client.on('close', () => resolve(false));
      client.on('error', () => resolve(false));
      setTimeout(() => { client.destroy(); resolve(false); }, 500);
    });
    assert.strictEqual(success, true);
  });

  await t.test('12. Valid ping/pong behavior works', async () => {
    const success = await new Promise<boolean>((resolve) => {
      const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
        client.write([
          'GET /connect?deviceKey=dev-secret HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '\r\n\r\n',
        ].join('\r\n'));
      });

      let upgraded = false;
      client.on('data', (chunk) => {
        if (!upgraded && chunk.toString().includes('101 Switching Protocols')) {
          upgraded = true;
          const mask = crypto.randomBytes(4);
          const payload = Buffer.from('ping-test', 'utf8');
          const header = Buffer.from([0x89, 0x80 | payload.length]);
          const masked = Buffer.alloc(payload.length);
          for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
          client.write(Buffer.concat([header, mask, masked]));
        } else if (upgraded) {
          if (chunk[0] === 0x8a) {
            client.end();
            resolve(true);
          }
        }
      });

      client.on('close', () => resolve(false));
      client.on('error', () => resolve(false));
      setTimeout(() => { client.destroy(); resolve(false); }, 500);
    });
    assert.strictEqual(success, true);
  });

  await t.test('13. Ping interleaved between fragmented data frames receives Pong and reassembles correctly', async () => {
    const success = await new Promise<boolean>((resolve) => {
      // Connect without deviceKey in query so initial connection is unauthenticated awaiting auth frame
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
      let gotPong = false;
      let gotWelcome = false;

      client.on('data', (chunk) => {
        if (!upgraded && chunk.toString().includes('101 Switching Protocols')) {
          upgraded = true;
          const mask = crypto.randomBytes(4);

          const p1 = Buffer.from('{"type":"auth","v":', 'utf8');
          const h1 = Buffer.from([0x01, 0x80 | p1.length]);
          const m1 = Buffer.alloc(p1.length);
          for (let i = 0; i < p1.length; i++) m1[i] = p1[i]! ^ mask[i % 4]!;

          const pingPayload = Buffer.from('ping-interleaved', 'utf8');
          const pingHeader = Buffer.from([0x89, 0x80 | pingPayload.length]);
          const pingMasked = Buffer.alloc(pingPayload.length);
          for (let i = 0; i < pingPayload.length; i++) pingMasked[i] = pingPayload[i]! ^ mask[i % 4]!;

          const p2 = Buffer.from('1,"deviceKey":"dev-secret"}', 'utf8');
          const h2 = Buffer.from([0x80, 0x80 | p2.length]);
          const m2 = Buffer.alloc(p2.length);
          for (let i = 0; i < p2.length; i++) m2[i] = p2[i]! ^ mask[i % 4]!;

          client.write(Buffer.concat([h1, mask, m1, pingHeader, mask, pingMasked, h2, mask, m2]));
        } else if (upgraded) {
          if (chunk.includes(Buffer.from([0x8a]))) {
            gotPong = true;
          }
          if (chunk.toString().includes('welcome')) {
            gotWelcome = true;
          }
          if (gotPong && gotWelcome) {
            client.end();
            resolve(true);
          }
        }
      });

      client.on('close', () => resolve(gotPong && gotWelcome));
      client.on('error', () => resolve(false));
      setTimeout(() => { client.destroy(); resolve(gotPong && gotWelcome); }, 1000);
    });
    assert.strictEqual(success, true);
  });

  await t.test('14. Extended payload length control frame (>125 bytes) is rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const header = Buffer.from([0x89, 0x80 | 126, 0x00, 0x7e]);
      const payload = crypto.randomBytes(126);
      const masked = Buffer.alloc(126);
      for (let i = 0; i < 126; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([header, mask, masked]);
    });
    assert.strictEqual(survived, false);
  });

  await t.test('15. Invalid close status codes (e.g. 1006, 999) are rejected', async () => {
    for (const invalidCode of [999, 1005, 1006, 1015, 2000, 5000]) {
      const survived = await connectAndSendRaw((mask) => {
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(invalidCode, 0);
        const header = Buffer.from([0x88, 0x80 | 2]);
        const masked = Buffer.alloc(2);
        for (let i = 0; i < 2; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
        return Buffer.concat([header, mask, masked]);
      });
      assert.strictEqual(survived, false);
    }
  });

  await t.test('16. Valid close status code with malformed UTF-8 reason is rejected', async () => {
    const survived = await connectAndSendRaw((mask) => {
      const statusBuf = Buffer.alloc(2);
      statusBuf.writeUInt16BE(1000, 0);
      const malformedUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
      const payload = Buffer.concat([statusBuf, malformedUtf8]);
      const header = Buffer.from([0x88, 0x80 | payload.length]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([header, mask, masked]);
    });
    assert.strictEqual(survived, false);
  });

  await new Promise<void>((resolve) => server.close(() => resolve()));
});
