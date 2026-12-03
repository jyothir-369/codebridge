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
  private sessionId: string | null = null;

  constructor(private registry: ToolRegistry) {}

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

  public connect() {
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

    this.setStatus('connecting');

    const config = vscode.workspace.getConfiguration('codebridge');
    const relayUrl = config.get<string>('relayUrl') || 'ws://127.0.0.1:8787/connect';
    const deviceKey = config.get<string>('deviceKey') || 'dev-secret-key';

    try {
      this.ws = createWebSocketClient(relayUrl, deviceKey);

      this.ws.onOpen(() => {
        this.reconnectAttempt = 0;
        this.setStatus('connected');
        this.sendHello();
        this.startHeartbeat();
      });

      this.ws.onMessage((raw: string) => {
        const decoded = decodeFrame(raw);
        if (decoded.ok) {
          this.handleFrame(decoded.frame);
        } else {
          console.error('CodeBridge client received invalid frame:', decoded.message);
        }
      });

      this.ws.onClose(() => {
        this.cleanupConnection();
        this.scheduleReconnect();
      });

      this.ws.onError(() => {
        this.cleanupConnection();
        this.scheduleReconnect();
      });
    } catch (err) {
      console.error('Failed to create WebSocket client:', err);
      this.setStatus('offline');
      this.scheduleReconnect();
    }
  }

  public disconnect() {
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
    this.connect();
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
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.status === 'connected') {
        try {
          const pingFrame: Frame = { type: 'ping', v: 1, t: Date.now() };
          this.ws.send(encodeFrame(pingFrame));
        } catch {}
      }
    }, 25000);
  }

  private scheduleReconnect() {
    if (this.isPaused || this.status === 'paused') return;
    if (this.reconnectTimer) return;

    this.setStatus('offline');

    // Backoff: 1, 2, 4, 8, 16, 30 s cap with +/- 20% jitter
    const delays = [1000, 2000, 4000, 8000, 16000, 30000];
    const baseDelay = delays[Math.min(this.reconnectAttempt, delays.length - 1)] || 30000;
    this.reconnectAttempt++;

    const jitter = baseDelay * (0.8 + Math.random() * 0.4);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, jitter);
  }

  private handleFrame(frame: Frame) {
    switch (frame.type) {
      case 'welcome': {
        this.sessionId = frame.session;
        break;
      }
      case 'call': {
        this.executeToolCall(frame);
        break;
      }
      case 'cancel': {
        // Handle cancel if needed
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
      // Check size for chunking (256KB inline max)
      const resJson = JSON.stringify(resultData);
      if (resJson.length > 262144) {
        // Chunk result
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
