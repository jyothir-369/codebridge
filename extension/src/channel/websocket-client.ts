import * as net from 'node:net';
import * as tls from 'node:tls';
import { createHash, randomBytes } from 'node:crypto';

export interface WebSocketClientAdapter {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (data: string) => void): void;
  onClose(cb: () => void): void;
  onError(cb: (err: unknown) => void): void;
}

/** Which implementation the last created client used (logged for diagnostics). */
export let lastWebSocketImpl: 'global' | 'builtin' | null = null;

export function createWebSocketClient(url: string, deviceKey?: string): WebSocketClientAdapter {
  let wsUrl = url;
  if (deviceKey && !wsUrl.includes('deviceKey=')) {
    const sep = wsUrl.includes('?') ? '&' : '?';
    wsUrl = `${wsUrl}${sep}deviceKey=${encodeURIComponent(deviceKey)}`;
  }

  const GlobalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  if (typeof GlobalWebSocket === 'function') {
    lastWebSocketImpl = 'global';
    return wrapGlobalWebSocket(GlobalWebSocket as new (url: string) => any, wsUrl);
  }
  // VS Code releases and forks that run Node 20 or older have no global WebSocket.
  lastWebSocketImpl = 'builtin';
  return createBuiltinWebSocket(wsUrl);
}

function wrapGlobalWebSocket(Impl: new (url: string) => any, wsUrl: string): WebSocketClientAdapter {
  const ws = new Impl(wsUrl);
  let openCb: (() => void) | undefined;
  let messageCb: ((data: string) => void) | undefined;
  let closeCb: (() => void) | undefined;
  let errorCb: ((err: unknown) => void) | undefined;

  ws.onopen = () => openCb?.();
  ws.onmessage = (event: { data: unknown }) => {
    const data = typeof event.data === 'string' ? event.data : String(event.data);
    messageCb?.(data);
  };
  ws.onclose = () => closeCb?.();
  ws.onerror = (err: unknown) => errorCb?.(err);

  return {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    onOpen: (cb) => { openCb = cb; },
    onMessage: (cb) => { messageCb = cb; },
    onClose: (cb) => { closeCb = cb; },
    onError: (cb) => { errorCb = cb; },
  };
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 1_048_576;

/**
 * Minimal RFC 6455 client over node:net / node:tls: text frames, ping/pong,
 * close, fragmentation and client-side masking. Enough for CodeBridge frames.
 */
function createBuiltinWebSocket(wsUrl: string): WebSocketClientAdapter {
  const u = new URL(wsUrl);
  const secure = u.protocol === 'wss:';
  if (!secure && u.protocol !== 'ws:') {
    throw new Error(`Unsupported WebSocket URL scheme: ${u.protocol}`);
  }
  const port = Number(u.port) || (secure ? 443 : 80);
  const key = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64');

  let openCb: (() => void) | undefined;
  let messageCb: ((data: string) => void) | undefined;
  let closeCb: (() => void) | undefined;
  let errorCb: ((err: unknown) => void) | undefined;

  let handshakeDone = false;
  let closed = false;
  let buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentedOpcode = 0;

  const socket: net.Socket = secure
    ? tls.connect({ host: u.hostname, port, servername: u.hostname })
    : net.connect({ host: u.hostname, port });

  const onConnect = () => {
    const pathAndQuery = `${u.pathname || '/'}${u.search}`;
    socket.write(
      `GET ${pathAndQuery} HTTP/1.1\r\n` +
      `Host: ${u.host}\r\n` +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Key: ${key}\r\n` +
      'Sec-WebSocket-Version: 13\r\n\r\n'
    );
  };
  socket.once(secure ? 'secureConnect' : 'connect', onConnect);

  const finish = () => {
    if (closed) return;
    closed = true;
    socket.destroy();
    closeCb?.();
  };

  const fail = (err: unknown) => {
    if (closed) return;
    errorCb?.(err);
    finish();
  };

  const sendFrame = (opcode: number, payload: Buffer) => {
    if (closed || !handshakeDone) return;
    const mask = randomBytes(4);
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = (payload[i] as number) ^ (mask[i % 4] as number);
    socket.write(Buffer.concat([header, mask, masked]));
  };

  const handleMessage = (opcode: number, payload: Buffer) => {
    if (opcode === 0x1) messageCb?.(payload.toString('utf8'));
    else if (opcode === 0x2) messageCb?.(payload.toString('utf8'));
  };

  const parseFrames = () => {
    while (buffer.length >= 2) {
      const b0 = buffer[0] as number;
      const b1 = buffer[1] as number;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) return fail(new Error('WebSocket frame too large'));
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_MESSAGE_BYTES) return fail(new Error('WebSocket frame too large'));
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + len) return;
      let payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const m = buffer.subarray(offset, offset + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) out[i] = (payload[i] as number) ^ (m[i % 4] as number);
        payload = out;
      } else {
        payload = Buffer.from(payload);
      }
      buffer = buffer.subarray(offset + maskLen + len);

      if (opcode === 0x8) {
        sendFrame(0x8, payload.subarray(0, 2));
        return finish();
      }
      if (opcode === 0x9) { sendFrame(0xa, payload); continue; }
      if (opcode === 0xa) continue;

      if (opcode === 0x0) {
        fragments.push(payload);
        if (fin) {
          const whole = Buffer.concat(fragments);
          fragments = [];
          handleMessage(fragmentedOpcode, whole);
        }
        continue;
      }
      if (!fin) {
        fragmentedOpcode = opcode;
        fragments = [payload];
        continue;
      }
      handleMessage(opcode, payload);
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!handshakeDone) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffer.length > 16_384) fail(new Error('WebSocket handshake response too large'));
        return;
      }
      const head = buffer.subarray(0, end).toString('latin1');
      buffer = buffer.subarray(end + 4);
      const lines = head.split('\r\n');
      if (!/^HTTP\/1\.1 101/.test(lines[0] ?? '')) {
        return fail(new Error(`WebSocket handshake rejected: ${lines[0] ?? 'no status line'}`));
      }
      const acceptLine = lines.find((l) => l.toLowerCase().startsWith('sec-websocket-accept:'));
      const accept = acceptLine ? acceptLine.slice(acceptLine.indexOf(':') + 1).trim() : '';
      if (accept !== expectedAccept) {
        return fail(new Error('WebSocket handshake failed: bad Sec-WebSocket-Accept'));
      }
      handshakeDone = true;
      openCb?.();
    }
    parseFrames();
  });

  socket.on('error', fail);
  socket.on('close', finish);

  return {
    send(data: string) {
      sendFrame(0x1, Buffer.from(data, 'utf8'));
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      if (handshakeDone) {
        const r = Buffer.from(reason, 'utf8');
        const payload = Buffer.alloc(2 + r.length);
        payload.writeUInt16BE(code, 0);
        r.copy(payload, 2);
        sendFrame(0x8, payload);
      }
      socket.end();
      setTimeout(() => socket.destroy(), 1000).unref();
    },
    onOpen: (cb) => { openCb = cb; },
    onMessage: (cb) => { messageCb = cb; },
    onClose: (cb) => { closeCb = cb; },
    onError: (cb) => { errorCb = cb; },
  };
}
