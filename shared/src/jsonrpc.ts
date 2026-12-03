export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

export function isRequest(obj: unknown): obj is JsonRpcRequest {
  if (!obj || typeof obj !== 'object') return false;
  const req = obj as Record<string, unknown>;
  return (
    req['jsonrpc'] === '2.0' &&
    typeof req['method'] === 'string' &&
    ('id' in req) &&
    (req['id'] === null || typeof req['id'] === 'string' || typeof req['id'] === 'number')
  );
}

export function isNotification(obj: unknown): obj is JsonRpcNotification {
  if (!obj || typeof obj !== 'object') return false;
  const notif = obj as Record<string, unknown>;
  return (
    notif['jsonrpc'] === '2.0' &&
    typeof notif['method'] === 'string' &&
    !('id' in notif)
  );
}

export function makeResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

export function makeError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  const errObj: { code: number; message: string; data?: unknown } = {
    code,
    message,
  };
  if (data !== undefined) {
    errObj.data = data;
  }
  return {
    jsonrpc: '2.0',
    id,
    error: errObj,
  };
}
