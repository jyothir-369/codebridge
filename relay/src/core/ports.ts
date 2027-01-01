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
  /**
   * Dedicated HMAC key for authorization envelopes. When unset the relay falls
   * back to `tokenSecret` (single-secret deployments). Either way the value must
   * be the one the extension holds (see shared/src/envelope-crypto.ts).
   */
  envelopeSigningSecret?: string | undefined;
  ownerPassHash?: string | undefined;
  allowedRedirectHosts?: string[] | undefined;
}

export interface ClientWorkspaceBinding {
  sessionId: string;
  tenantId: string | null;
  workspaceId: string;
}

/**
 * Server-generated MCP session identity. A session is always issued by the relay
 * (never caller-provided) and is scoped to one verified principal and tenant.
 */
export interface McpSessionRecord {
  mcpSessionId: string;
  clientId: string;
  tenantId: string | null;
  expiresAt: number;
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
  /**
   * Server-side HMAC key used to sign authorization envelopes. The key is never
   * sent to clients; it must be the same shared secret the extension verifies
   * envelopes with (see ServerKeyContract in relay/src/core/key-contract.ts).
   */
  getEnvelopeSigningSecret?(): string;
  /**
   * Resolve the immutable workspace binding for an authenticated MCP session
   * (keyed by the verified principal, tenant and server-issued session id).
   * Returns null when unbound, or when the bound extension session has gone
   * away (stale bindings are never honoured).
   *
   * MANDATORY: this is part of the workspace-binding security boundary. A Ports
   * implementation that omits it is a configuration error and every MCP
   * operation fails closed (see relay/src/core/mcp.ts).
   */
  resolveClientWorkspace(
    clientId: string,
    tenantId?: string | null,
    mcpSessionId?: string | null
  ): ClientWorkspaceBinding | null;
  /**
   * Establish the server-side immutable binding for an authenticated MCP
   * session: one extension session and exactly one authorized workspace.
   * Selection is restricted to workspaces already authorized for that session.
   *
   * MANDATORY, same fail-closed semantics as resolveClientWorkspace.
   */
  establishClientWorkspaceBinding(
    clientId: string,
    tenantId: string | null,
    workspaceHint?: string,
    mcpSessionId?: string | null
  ): ClientWorkspaceBinding;

  /** Issue a server-generated MCP session identity. Mandatory; never derived from caller input. */
  createMcpSession(clientId: string, tenantId: string | null): McpSessionRecord;
  /** Resolve a live, non-expired MCP session. Returns null when unknown, expired or malformed. */
  resolveMcpSession(mcpSessionId: string | null | undefined): McpSessionRecord | null;
  /** Revoke one MCP session and only the binding that belongs to it. */
  revokeMcpSession(mcpSessionId: string): void;
}
