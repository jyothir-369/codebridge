import { CallFrame, ResultFrame, ErrorFrame } from '@codebridge/shared';

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
  annotations?: {
    readOnlyHint?: boolean;
  };
}

export interface AuditEntry {
  at: number;
  tool: string;
  args: unknown;
  bytesReturned?: number;
  redactedCount?: number;
}

export interface KeyValue {
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string): Promise<void> | void;
  delete(key: string): Promise<void> | void;
}

export interface RelayConfig {
  devMode?: boolean | string | undefined;
  devDeviceKey?: string | undefined;
  deviceKeyHash?: string | undefined;
  tokenSecret?: string | undefined;
  ownerPassHash?: string | undefined;
  allowedRedirectHosts?: string[] | undefined;
}

export interface Ports {
  forward(call: CallFrame): Promise<ResultFrame | ErrorFrame>;
  isOnline(): boolean;
  cachedTools(): ToolDef[] | null;
  now(): number;
  randomId(prefix: string): string;
  config: RelayConfig;
  audit(entry: AuditEntry): void;
  store: KeyValue;
}
