import { Ports, ToolDef, ClientWorkspaceBinding } from './ports.js';
import {
  JsonRpcResponse,
  makeResult,
  makeError,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_INTERNAL_ERROR,
} from '@codebridge/shared';
import { CallFrame } from '@codebridge/shared';
import type { VerifiedPrincipal } from './guard.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export const DEFAULT_TOOLS: ToolDef[] = [
  {
    name: 'echo',
    title: 'Echo',
    description: 'Echo back input arguments for testing',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to echo' },
      },
      required: ['text'],
    },
    annotations: {
      readOnlyHint: true,
    },
  },
  {
    name: 'repo_map',
    title: 'Repository Map',
    description: 'Get an overview of the repository structure and modules',
    inputSchema: {
      type: 'object',
      properties: {
        depth: { type: 'number', description: 'Directory depth (default 2)' },
      },
    },
    annotations: {
      readOnlyHint: true,
    },
  },
];

export const INSTRUCTIONS =
  'In a new conversation, call resume_context first, then repo_map if there is no memory yet. Read files only as needed. Before finishing, save important findings with remember.';

/**
 * The workspace-binding infrastructure is mandatory. A Ports adapter that does
 * not implement every binding operation is a configuration error, and every
 * MCP entry point fails closed rather than silently bypassing the boundary.
 */
function missingBindingInfrastructure(ports: Ports): string[] {
  const missing: string[] = [];
  if (typeof ports.resolveClientWorkspace !== 'function') missing.push('resolveClientWorkspace');
  if (typeof ports.establishClientWorkspaceBinding !== 'function') missing.push('establishClientWorkspaceBinding');
  if (typeof ports.createMcpSession !== 'function') missing.push('createMcpSession');
  if (typeof ports.resolveMcpSession !== 'function') missing.push('resolveMcpSession');
  if (typeof ports.revokeMcpSession !== 'function') missing.push('revokeMcpSession');
  return missing;
}

/** Reads the server-issued MCP session identity from the HTTP request headers. */
function readMcpSessionHeader(request?: Request): string | null {
  if (!request || typeof request.headers?.get !== 'function') return null;
  const raw = request.headers.get('mcp-session-id');
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

/**
 * Resolve the server-authoritative workspace binding for one MCP session.
 * A binding, if one exists, is immutable and is the ONLY workspace the client
 * may address. Returns null when the MCP session is not yet bound.
 */
function resolveBinding(
  ports: Ports,
  principal: VerifiedPrincipal,
  mcpSessionId: string
): ClientWorkspaceBinding | null {
  return ports.resolveClientWorkspace(principal.clientId, principal.tenantId, mcpSessionId);
}

/**
 * Establish the immutable binding during `initialize`. A caller-supplied
 * workspace hint is accepted only as a *selection* among workspaces already
 * authorized for an authenticated extension session — it can never grant
 * new access.
 */
function establishBinding(
  ports: Ports,
  principal: VerifiedPrincipal,
  params: Record<string, unknown>,
  mcpSessionId: string
): ClientWorkspaceBinding {
  const hintRaw =
    params['workspaceId'] ?? params['workspace'] ??
    (params['params'] && typeof params['params'] === 'object'
      ? (params['params'] as Record<string, unknown>)['workspaceId']
      : undefined);
  const workspaceHint = typeof hintRaw === 'string' && hintRaw.trim() ? hintRaw.trim() : undefined;
  return ports.establishClientWorkspaceBinding(principal.clientId, principal.tenantId, workspaceHint, mcpSessionId);
}

export async function handleMcpRequest(
  requestJson: unknown,
  ports: Ports,
  clientId?: string | VerifiedPrincipal,
  request?: Request
): Promise<JsonRpcResponse | null> {
  if (!requestJson || typeof requestJson !== 'object') {
    return makeError(null, JSONRPC_INVALID_REQUEST, 'Invalid JSON-RPC request object');
  }

  const req = requestJson as Record<string, unknown>;
  const id = ('id' in req && (req['id'] === null || typeof req['id'] === 'string' || typeof req['id'] === 'number'))
    ? (req['id'] as string | number | null)
    : null;

  const method = req['method'];
  if (typeof method !== 'string') {
    return makeError(id, JSONRPC_INVALID_REQUEST, 'Missing or invalid method');
  }

  const params = (req['params'] && typeof req['params'] === 'object')
    ? (req['params'] as Record<string, unknown>)
    : {};

  // Normalise the verified principal supplied by the router/guard.
  const principal: VerifiedPrincipal | null = typeof clientId === 'string'
    ? (clientId.trim() ? { clientId, tenantId: null } : null)
    : (clientId && typeof clientId === 'object' && typeof clientId.clientId === 'string' && clientId.clientId.trim()
      ? { clientId: clientId.clientId, tenantId: clientId.tenantId ?? null }
      : null);

  switch (method) {
    case 'initialize': {
      const clientProtocolVersion = typeof params['protocolVersion'] === 'string'
        ? params['protocolVersion']
        : '';

      const negotiatedVersion = clientProtocolVersion === MCP_PROTOCOL_VERSION
        ? MCP_PROTOCOL_VERSION
        : MCP_PROTOCOL_VERSION;

      // No verified principal -> no session, no information disclosure.
      if (!principal) {
        return makeResult(id, {
          content: [{ type: 'text', text: 'not_allowed: Missing verified server-authenticated principal (fail closed)' }],
          isError: true,
        });
      }

      // Binding infrastructure is mandatory: never initialize a "successful"
      // CodeBridge session when workspace binding cannot be enforced.
      const missing = missingBindingInfrastructure(ports);
      if (missing.length > 0) {
        return makeError(
          id,
          JSONRPC_INTERNAL_ERROR,
          `not_allowed: Workspace binding infrastructure is not configured (${missing.join(', ')})`
        );
      }

      // A caller may present an issued MCP session id (e.g. re-initialization).
      // It is validated server-side and must belong to this principal + tenant.
      const headerSessionId = readMcpSessionHeader(request);
      let mcpSessionId: string | null = null;
      if (headerSessionId) {
        const existing = ports.resolveMcpSession(headerSessionId);
        if (!existing) {
          return makeError(id, JSONRPC_INVALID_REQUEST, 'not_allowed: Unknown, expired or revoked MCP session id');
        }
        if (existing.clientId !== principal.clientId || (existing.tenantId || '') !== (principal.tenantId || '')) {
          return makeError(id, JSONRPC_INVALID_REQUEST, 'not_allowed: MCP session id belongs to a different principal');
        }
        mcpSessionId = existing.mcpSessionId;
      }

      // Establish the server-managed identity binding for this AI-client session.
      // This is the production lifecycle hook: the binding is immutable and is
      // re-checked on every tools/call (never trusted from the caller).
      try {
        const session = mcpSessionId
          ? { mcpSessionId }
          : ports.createMcpSession(principal.clientId, principal.tenantId);
        const binding = establishBinding(ports, principal, params, session.mcpSessionId);
        // A "successful" initialize without a real, server-authoritative
        // workspace binding is a fail-open condition: refuse it outright.
        if (!binding || typeof binding.workspaceId !== 'string' || !binding.workspaceId.trim()) {
          return makeError(id, JSONRPC_INVALID_REQUEST, 'not_allowed: Workspace binding was not established (fail closed)');
        }
        return makeResult(id, {
          protocolVersion: negotiatedVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'codebridge', version: '1.0.0' },
          instructions: INSTRUCTIONS,
          workspace: { id: binding.workspaceId, bound: true },
          // Server-issued identity for this MCP session. Subsequent requests
          // present it as `Mcp-Session-Id`; it can never be self-assigned.
          mcpSessionId: session.mcpSessionId,
        });
      } catch (err: unknown) {
        return makeError(id, JSONRPC_INVALID_REQUEST, err instanceof Error ? err.message : String(err));
      }
    }

    case 'notifications/initialized':
    case 'initialize/initialized': {
      return null;
    }

    case 'ping': {
      return makeResult(id, {});
    }

    case 'tools/list': {
      const tools = ports.cachedTools() || DEFAULT_TOOLS;
      return makeResult(id, {
        tools,
      });
    }

    case 'tools/call': {
      const toolName = params['name'];
      if (typeof toolName !== 'string') {
        return makeResult(id, {
          content: [{ type: 'text', text: 'Invalid or missing tool name' }],
          isError: true,
        });
      }

      const args = (params['arguments'] && typeof params['arguments'] === 'object')
        ? (params['arguments'] as Record<string, unknown>)
        : {};

      if (!principal) {
        return makeResult(id, {
          content: [{ type: 'text', text: 'not_allowed: Missing verified server-authenticated principal (fail closed)' }],
          isError: true,
        });
      }

      // Binding infrastructure is mandatory for every tool call.
      const missing = missingBindingInfrastructure(ports);
      if (missing.length > 0) {
        return makeResult(id, {
          content: [{
            type: 'text',
            text: `not_allowed: Workspace binding infrastructure is not configured (${missing.join(', ')})`,
          }],
          isError: true,
        });
      }

      // A tool call is only valid inside a server-issued MCP session.
      const presentedSessionId = readMcpSessionHeader(request);
      if (!presentedSessionId) {
        return makeResult(id, {
          content: [{
            type: 'text',
            text: 'not_allowed: Missing Mcp-Session-Id header: initialize first to obtain a server-issued session',
          }],
          isError: true,
        });
      }
      const mcpSession = ports.resolveMcpSession(presentedSessionId);
      if (!mcpSession) {
        return makeResult(id, {
          content: [{
            type: 'text',
            text: 'not_allowed: Unknown, expired or revoked MCP session (initialize again)',
          }],
          isError: true,
        });
      }
      if (mcpSession.clientId !== principal.clientId ||
          (mcpSession.tenantId || '') !== (principal.tenantId || '')) {
        return makeResult(id, {
          content: [{
            type: 'text',
            text: 'not_allowed: Mcp-Session-Id does not belong to this authenticated principal',
          }],
          isError: true,
        });
      }

      // The bound workspace is the ONLY workspace this client may address.
      // A caller-supplied args.project is never an authorization boundary.
      const binding = resolveBinding(ports, principal, mcpSession.mcpSessionId);
      if (!binding) {
        return makeResult(id, {
          content: [{
            type: 'text',
            text: 'not_allowed: This AI client session has no established workspace binding (initialize first)',
          }],
          isError: true,
        });
      }
      const requested = typeof args['project'] === 'string' ? args['project'].trim() : undefined;
      if (requested && requested !== binding.workspaceId) {
        return makeResult(id, {
          content: [{
            type: 'text',
            text: `not_allowed: Session is bound to workspace ${binding.workspaceId}; ` +
              `project argument "${requested}" cannot switch the bound workspace`,
          }],
          isError: true,
        });
      }
      const boundWorkspaceId = binding.workspaceId;
      if (!boundWorkspaceId) {
        return makeResult(id, {
          content: [{
            type: 'text',
            text: 'not_allowed: Binding has no server-authoritative workspaceId (fail closed)',
          }],
          isError: true,
        });
      }

      const callId = ports.randomId('r-');
      const callFrame: CallFrame = {
        type: 'call',
        v: 1,
        id: callId,
        tool: toolName,
        args,
        deadlineMs: 20000,
        client: principal.clientId,
        workspaceId: boundWorkspaceId,
        mcpSessionId: mcpSession.mcpSessionId,
      };

      try {
        const frameRes = await ports.forward(callFrame);
        if (frameRes.type === 'result') {
          const data = frameRes.data;
          if (data && typeof data === 'object') {
            return makeResult(id, data);
          }
          return makeResult(id, {
            content: [{ type: 'text', text: String(data) }],
          });
        } else if (frameRes.type === 'error') {
          return makeResult(id, {
            content: [{ type: 'text', text: `Tool error [${frameRes.code}]: ${frameRes.message}` }],
            isError: true,
          });
        } else {
          return makeResult(id, {
            content: [{ type: 'text', text: 'Unknown response frame from channel' }],
            isError: true,
          });
        }
      } catch (err: unknown) {
        const errMessage = err instanceof Error ? err.message : String(err);
        return makeResult(id, {
          content: [{ type: 'text', text: `Workspace offline or invocation failed: ${errMessage}` }],
          isError: true,
        });
      }
    }

    default: {
      return makeError(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }
}
