import * as crypto from 'node:crypto';
import * as http from 'node:http';
import { Socket } from 'node:net';
import { decodeFrame, encodeFrame, Frame, FRAME_MAX_BYTES } from '@codebridge/shared';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface WebSocketConnection {
  socket: Socket;
  send(frame: Frame): void;
  close(reason?: string): void;
  onMessage(callback: (frame: Frame) => void): void;
  onClose(callback: () => void): void;
}

export function handleWebSocketUpgrade(
  req: http.IncomingMessage,
  socket: Socket,
  head: Buffer,
  deviceKeyHash: string | undefined,
  providedDeviceKey?: string,
  onConnect?: (conn: WebSocketConnection) => void
): boolean {
  const upgradeHeader = req.headers['upgrade'];
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    socket.destroy();
    return false;
  }

  const wsKey = req.headers['sec-websocket-key'];
  const wsVersion = req.headers['sec-websocket-version'];
  if (!wsKey || wsVersion !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return false;
  }

  // Verify device key if required
  if (deviceKeyHash && providedDeviceKey) {
    const providedHash = crypto.createHash('sha256').update(providedDeviceKey).digest('hex');
    if (providedHash !== deviceKeyHash) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return false;
    }
  }

  const acceptKey = crypto
    .createHash('sha1')
    .update(wsKey + WS_GUID)
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
    '\r\n',
  ];
  socket.write(responseHeaders.join('\r\n'));

  // If there was extra head data after upgrade headers
  let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

  const wsConn: WebSocketConnection = {
    socket,
    send(frame: Frame) {
      if (socket.destroyed) return;
      try {
        const json = encodeFrame(frame);
        const payload = Buffer.from(json, 'utf8');
        const len = payload.length;
        let header: Buffer;

        if (len < 126) {
          header = Buffer.from([0x81, len]);
        } else if (len < 65536) {
          header = Buffer.alloc(4);
          header[0] = 0x81;
          header[1] = 126;
          header.writeUInt16BE(len, 2);
        } else {
          header = Buffer.alloc(10);
          header[0] = 0x81;
          header[1] = 127;
          header.writeBigUInt64BE(BigInt(len), 2);
        }

        socket.write(Buffer.concat([header, payload]));
      } catch (err) {
        console.error('Error sending WebSocket frame:', err);
      }
    },
    close(reason = 'normal') {
      if (socket.destroyed) return;
      try {
        const closeFrame = Buffer.from([0x88, 0x00]);
        socket.write(closeFrame, () => {
          socket.end();
        });
      } catch {
        socket.destroy();
      }
    },
    onMessage(callback) {
      messageCb = callback;
    },
    onClose(callback) {
      closeCb = callback;
    },
  };

  let messageCb: ((frame: Frame) => void) | undefined;
  let closeCb: (() => void) | undefined;

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    processBuffer();
  });

  socket.on('close', () => {
    if (closeCb) closeCb();
  });

  socket.on('error', () => {
    socket.destroy();
  });

  function processBuffer() {
    while (buffer.length >= 2) {
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;

      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;

      let offset = 2;
      if (payloadLen === 126) {
        if (buffer.length < offset + 2) return;
        payloadLen = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buffer.length < offset + 8) return;
        const bigLen = buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(FRAME_MAX_BYTES)) {
          wsConn.close('too_large');
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > FRAME_MAX_BYTES) {
        wsConn.close('too_large');
        return;
      }

      let maskingKey: Buffer | undefined;
      if (masked) {
        if (buffer.length < offset + 4) return;
        maskingKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if (buffer.length < offset + payloadLen) {
        return;
      }

      let payload = buffer.subarray(offset, offset + payloadLen);
      buffer = buffer.subarray(offset + payloadLen);

      if (masked && maskingKey) {
        const unmasked = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i++) {
          unmasked[i] = payload[i]! ^ maskingKey[i % 4]!;
        }
        payload = unmasked;
      }

      if (opcode === 0x8) {
        socket.end();
        return;
      } else if (opcode === 0x9) {
        const pongHeader = Buffer.from([0x8a, payload.length]);
        socket.write(Buffer.concat([pongHeader, payload]));
        continue;
      } else if (opcode === 0xa) {
        continue;
      } else if (opcode === 0x1) {
        const text = payload.toString('utf8');
        const decoded = decodeFrame(text);
        if (decoded.ok) {
          if (messageCb) messageCb(decoded.frame);
        } else {
          wsConn.send({
            type: 'error',
            v: 1,
            id: 'r-error',
            code: decoded.code,
            message: decoded.message,
          });
        }
      }
    }
  }

  if (onConnect) {
    onConnect(wsConn);
  }

  return true;
}
