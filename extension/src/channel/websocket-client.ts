export interface WebSocketClientAdapter {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (data: string) => void): void;
  onClose(cb: () => void): void;
  onError(cb: (err: any) => void): void;
}

export function createWebSocketClient(url: string, deviceKey?: string): WebSocketClientAdapter {
  let wsUrl = url;
  if (deviceKey && !wsUrl.includes('deviceKey=')) {
    const sep = wsUrl.includes('?') ? '&' : '?';
    wsUrl = `${wsUrl}${sep}deviceKey=${encodeURIComponent(deviceKey)}`;
  }

  // VS Code extension host runtime provides global WebSocket in modern versions
  const WebSocketImpl = (globalThis as any).WebSocket;
  if (!WebSocketImpl) {
    throw new Error('Global WebSocket is not available in this Node environment.');
  }

  const ws = new WebSocketImpl(wsUrl);

  let openCb: (() => void) | undefined;
  let messageCb: ((data: string) => void) | undefined;
  let closeCb: (() => void) | undefined;
  let errorCb: ((err: any) => void) | undefined;

  ws.onopen = () => {
    if (openCb) openCb();
  };

  ws.onmessage = (event: any) => {
    const data = typeof event.data === 'string' ? event.data : event.data.toString();
    if (messageCb) messageCb(data);
  };

  ws.onclose = () => {
    if (closeCb) closeCb();
  };

  ws.onerror = (err: any) => {
    if (errorCb) errorCb(err);
  };

  return {
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
    onOpen(cb) {
      openCb = cb;
    },
    onMessage(cb) {
      messageCb = cb;
    },
    onClose(cb) {
      closeCb = cb;
    },
    onError(cb) {
      errorCb = cb;
    },
  };
}
