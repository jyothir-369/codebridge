import * as vscode from 'vscode';
import { decodeFrame, encodeFrame, Frame, CallFrame } from '@codebridge/shared';
import { ToolRegistry } from '../tools/registry.js';
import { createWebSocketClient, WebSocketClientAdapter } from './websocket-client.js';

export type ConnectionStatus = 'connected' | 'connecting' | 'offline' | 'paused';

export class CodeBridgeClient {
  private ws: WebSocketClientAdapter | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private status: ConnectionStatus = 'offline';
  private statusListeners: Array<(status: ConnectionStatus) => void> = [];
  private isPaused = false;
  private manuallyDisconnected = false;
  private userDisconnected = false;
  private generation = 0;
  private sessionId: string | null = null;
  private lastMessageTime = Date.now();
  private pendingDeviceKey: string | undefined;

  constructor(private registry: ToolRegistry, private secretStorage?: vscode.SecretStorage) {}

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  public onStatusChange(listener: (status: ConnectionStatus) => void) {
    this.statusListeners.push(listener);
    listener(this.status);
  }

  private setStatus(newStatus: ConnectionStatus) {
    this.status = newStatus;
    for (const l of this.statusListeners) {
      l(newStatus);
    }
  }

  public async connect() {
    if (this.isPaused) {
      this.setStatus('paused');
      return;
    }

    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }

    this.manuallyDisconnected = false;
    this.setStatus('connecting');
    const gen = ++this.generation;
    const isCurrent = () => gen === this.generation;

    const config = vscode.workspace.getConfiguration('codebridge');
    const relayUrl = config.get<string>('relayUrl') || 'ws://127.0.0.1:8787/connect';

    let deviceKey = config.get<string>('deviceKey') || '';
    if (this.secretStorage) {
      try {
        const stored = await this.secretStorage.get('codebridge.deviceKey');
        if (stored) {
          deviceKey = stored;
        }
      } catch {}
    }

    if (!isCurrent()) return;

    // Device key is sent in an auth frame after the WebSocket opens, not in the URL,
    // so it never appears in relay/proxy logs.
    this.pendingDeviceKey = deviceKey || undefined;

    try {
      const ws = createWebSocketClient(relayUrl);
      this.ws = ws;

      ws.onOpen(() => {
        if (!isCurrent()) return;
        this.reconnectAttempt = 0;
        this.setStatus('connected');
        this.lastMessageTime = Date.now();
        // Send device key in an auth frame so it never appears in relay/proxy logs.
        if (this.pendingDeviceKey) {
          const authFrame: Frame = { type: 'auth', v: 1, deviceKey: this.pendingDeviceKey };
          ws.send(encodeFrame(authFrame));
        }
        this.sendHello();
        this.startHeartbeat();
      });

      this.ws.onMessage((raw: string) => {
        if (!isCurrent()) return;
        this.lastMessageTime = Date.now();
        const decoded = decodeFrame(raw);
        if (decoded.ok) {
          this.handleFrame(decoded.frame);
        } else {
          console.error('CodeBridge client received invalid frame:', decoded.message);
        }
      });

      this.ws.onClose(() => {
        if (!isCurrent()) return;
        this.cleanupConnection();
        this.scheduleReconnect();
      });

      this.ws.onError((err) => {
        if (!isCurrent()) return;
        console.error('CodeBridge connection error:', err);
        this.cleanupConnection();
        this.scheduleReconnect();
      });
    } catch (err) {
      console.error('Failed to create WebSocket client:', err);
      this.setStatus('offline');
      this.scheduleReconnect();
    }
  }

  /**
   * Called when this VS Code window gains focus. The relay keeps one active window (newest wins),
   * so the window you are working in takes over unless you paused or disconnected it yourself.
   */
  public claim() {
    if (this.isPaused || this.userDisconnected) return;
    if (this.status === 'connected' || this.status === 'connecting') return;
    void this.connect();
  }

  public disconnect(byUser = false) {
    this.userDisconnected = byUser;
    this.manuallyDisconnected = true;
    this.generation++;
    this.cleanupConnection();
    this.setStatus('offline');
  }

  public pause() {
    this.isPaused = true;
    this.disconnect();
    this.setStatus('paused');
  }

  public resume() {
    this.isPaused = false;
    this.userDisconnected = false;
    void this.connect();
  }

  private cleanupConnection() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  private sendHello() {
    if (!this.ws) return;
    const workspaceFolders = vscode.workspace.workspaceFolders || [];
    const projects = workspaceFolders.map((f, idx) => ({
      id: `proj-${idx}-${f.name}`,
      name: f.name,
    }));

    const tools = this.registry.listDefinitions();

    const helloFrame: Frame = {
      type: 'hello',
      v: 1,
      device: 'laptop-1',
      extVersion: '1.0.0',
      projects,
      tools,
    };

    try {
      this.ws.send(encodeFrame(helloFrame));
    } catch (err) {
      console.error('Failed to send hello frame:', err);
    }
  }

  private startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.lastMessageTime = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.status !== 'connected') return;

      const now = Date.now();
      if (now - this.lastMessageTime > 75000) {
        console.warn('CodeBridge: No message/pong received for 75s, reconnecting...');
        this.cleanupConnection();
        this.scheduleReconnect();
        return;
      }

      try {
        const pingText = JSON.stringify({ type: 'ping', v: 1 });
        this.ws.send(pingText);
      } catch {}
    }, 25000);
  }

  private scheduleReconnect() {
    if (this.isPaused || this.status === 'paused') return;
    if (this.manuallyDisconnected) return;
    if (this.reconnectTimer) return;

    this.setStatus('offline');

    // Backoff: 1, 2, 4, 8, 16, 30 s cap with +/- 20% jitter
    const delays = [1000, 2000, 4000, 8000, 16000, 30000];
    const baseDelay = delays[Math.min(this.reconnectAttempt, delays.length - 1)] || 30000;
    this.reconnectAttempt++;

    const jitter = baseDelay * (0.8 + Math.random() * 0.4);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, jitter);
  }

  private handleFrame(frame: Frame) {
    switch (frame.type) {
      case 'welcome': {
        this.sessionId = frame.session;
        break;
      }
      case 'call': {
        void this.executeToolCall(frame);
        break;
      }
      case 'cancel': {
        break;
      }
      case 'pong': {
        break;
      }
      case 'bye': {
        this.disconnect();
        break;
      }
      default:
        break;
    }
  }

  private async executeToolCall(call: CallFrame) {
    if (!this.ws) return;
    try {
      const resultData = await this.registry.execute(call.tool, call.args, call.client);
      const resJson = JSON.stringify(resultData);
      if (resJson.length > 262144) {
        const chunkSize = 200000;
        const total = Math.ceil(resJson.length / chunkSize);
        for (let i = 1; i <= total; i++) {
          const chunkData = resJson.substring((i - 1) * chunkSize, i * chunkSize);
          const chunkFrame: Frame = {
            type: 'chunk',
            v: 1,
            id: call.id,
            seq: i,
            total,
            data: chunkData,
          };
          this.ws.send(encodeFrame(chunkFrame));
        }
      } else {
        const resultFrame: Frame = {
          type: 'result',
          v: 1,
          id: call.id,
          ok: true,
          data: resultData,
        };
        this.ws.send(encodeFrame(resultFrame));
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const errFrame: Frame = {
        type: 'error',
        v: 1,
        id: call.id,
        code: msg.includes('unknown_tool') ? 'unknown_tool' : 'internal',
        message: msg,
      };
      try {
        this.ws.send(encodeFrame(errFrame));
      } catch {}
    }
  }
}
