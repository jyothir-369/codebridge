import { Ports, ToolDef } from './ports.js';
import {
  JsonRpcResponse,
  makeResult,
  makeError,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_INVALID_REQUEST,
} from '@codebridge/shared';
import { CallFrame } from '@codebridge/shared';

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

export async function handleMcpRequest(
  requestJson: unknown,
  ports: Ports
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

  switch (method) {
    case 'initialize': {
      const clientProtocolVersion = typeof params['protocolVersion'] === 'string'
        ? params['protocolVersion']
        : MCP_PROTOCOL_VERSION;

      const clientInfo = params['clientInfo'] && typeof params['clientInfo'] === 'object'
        ? (params['clientInfo'] as Record<string, unknown>)
        : undefined;
      const clientName = clientInfo && typeof clientInfo['name'] === 'string'
        ? String(clientInfo['name'])
        : 'claude';

      if (ports.setClientName) {
        ports.setClientName(clientName);
      } else {
        (ports as any).clientName = clientName;
      }

      const negotiatedVersion = clientProtocolVersion === MCP_PROTOCOL_VERSION
        ? MCP_PROTOCOL_VERSION
        : MCP_PROTOCOL_VERSION;

      return makeResult(id, {
        protocolVersion: negotiatedVersion,
        capabilities: {
          tools: {
            listChanged: false,
          },
        },
        serverInfo: {
          name: 'codebridge',
          version: '1.0.0',
        },
        instructions: INSTRUCTIONS,
      });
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

      const callId = ports.randomId('r-');
      const callFrame: CallFrame = {
        type: 'call',
        v: 1,
        id: callId,
        tool: toolName,
        args,
        deadlineMs: 20000,
        client: ports.clientName || 'claude',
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
