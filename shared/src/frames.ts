import { ErrorCode } from './errors.js';
import { FRAME_MAX_BYTES } from './limits.js';

export interface ProjectInfo {
  id: string;
  name: string;
}

export interface HelloFrame {
  type: 'hello';
  v: number;
  device: string;
  extVersion: string;
  projects: ProjectInfo[];
  tools?: unknown[];
}

export interface WelcomeFrame {
  type: 'welcome';
  v: number;
  session: string;
  heartbeatMs: number;
  relayVersion?: string;
}

export interface CallFrame {
  type: 'call';
  v: number;
  id: string;
  tool: string;
  args: Record<string, unknown>;
  deadlineMs: number;
  client?: string;
}

export interface ResultFrame {
  type: 'result';
  v: number;
  id: string;
  ok: true;
  data: unknown;
}

export interface ChunkFrame {
  type: 'chunk';
  v: number;
  id: string;
  seq: number;
  total: number;
  data: string;
}

export interface ErrorFrame {
  type: 'error';
  v: number;
  id: string;
  code: ErrorCode;
  message: string;
}

export interface CancelFrame {
  type: 'cancel';
  v: number;
  id: string;
}

export interface PingFrame {
  type: 'ping';
  v: number;
  t: number;
}

export interface PongFrame {
  type: 'pong';
  v: number;
  t: number;
}

export interface ByeFrame {
  type: 'bye';
  v: number;
  reason: string;
}

export interface AuthFrame {
  type: 'auth';
  v: number;
  deviceKey: string;
}

export type Frame =
  | HelloFrame
  | WelcomeFrame
  | CallFrame
  | ResultFrame
  | ChunkFrame
  | ErrorFrame
  | CancelFrame
  | PingFrame
  | PongFrame
  | ByeFrame
  | AuthFrame;

const ERROR_CODES: ErrorCode[] = [
  'bad_frame',
  'unknown_tool',
  'bad_args',
  'not_allowed',
  'not_found',
  'too_large',
  'timeout',
  'offline',
  'internal',
];

export function encodeFrame(frame: Frame): string {
  const json = JSON.stringify(frame);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > FRAME_MAX_BYTES) {
    throw new Error(`Frame exceeds maximum size of ${FRAME_MAX_BYTES} bytes`);
  }
  return json;
}

export function decodeFrame(
  raw: string | Buffer
): { ok: true; frame: Frame } | { ok: false; code: ErrorCode; message: string } {
  const buffer = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;

  if (buffer.length > FRAME_MAX_BYTES) {
    return { ok: false, code: 'too_large', message: `Frame exceeds max size ${FRAME_MAX_BYTES}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch {
    return { ok: false, code: 'bad_frame', message: 'Invalid JSON' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, code: 'bad_frame', message: 'Frame must be a JSON object' };
  }

  const obj = parsed as Record<string, unknown>;

  if (typeof obj['v'] !== 'number') {
    return { ok: false, code: 'bad_frame', message: 'Missing or invalid version "v"' };
  }

  const type = obj['type'];
  if (typeof type !== 'string') {
    return { ok: false, code: 'bad_frame', message: 'Missing or invalid frame "type"' };
  }

  switch (type) {
    case 'hello': {
      if (
        typeof obj['device'] !== 'string' ||
        typeof obj['extVersion'] !== 'string' ||
        !Array.isArray(obj['projects']) ||
        (obj['tools'] !== undefined && !Array.isArray(obj['tools']))
      ) {
        return { ok: false, code: 'bad_frame', message: 'Invalid hello frame fields' };
      }
      for (const p of obj['projects']) {
        if (!p || typeof p !== 'object' || typeof (p as any).id !== 'string' || typeof (p as any).name !== 'string') {
          return { ok: false, code: 'bad_frame', message: 'Invalid project entry in hello frame' };
        }
      }
      return { ok: true, frame: parsed as HelloFrame };
    }
    case 'welcome': {
      if (typeof obj['session'] !== 'string' || typeof obj['heartbeatMs'] !== 'number') {
        return { ok: false, code: 'bad_frame', message: 'Invalid welcome frame fields' };
      }
      return { ok: true, frame: parsed as WelcomeFrame };
    }
    case 'call': {
      if (
        typeof obj['id'] !== 'string' ||
        typeof obj['tool'] !== 'string' ||
        !obj['args'] ||
        typeof obj['args'] !== 'object' ||
        typeof obj['deadlineMs'] !== 'number' ||
        (obj['client'] !== undefined && typeof obj['client'] !== 'string')
      ) {
        return { ok: false, code: 'bad_frame', message: 'Invalid call frame fields' };
      }
      return { ok: true, frame: parsed as CallFrame };
    }
    case 'result': {
      if (typeof obj['id'] !== 'string' || obj['ok'] !== true || !('data' in obj)) {
        return { ok: false, code: 'bad_frame', message: 'Invalid result frame fields' };
      }
      return { ok: true, frame: parsed as ResultFrame };
    }
    case 'chunk': {
      if (
        typeof obj['id'] !== 'string' ||
        typeof obj['seq'] !== 'number' ||
        typeof obj['total'] !== 'number' ||
        typeof obj['data'] !== 'string'
      ) {
        return { ok: false, code: 'bad_frame', message: 'Invalid chunk frame fields' };
      }
      return { ok: true, frame: parsed as ChunkFrame };
    }
    case 'error': {
      if (
        typeof obj['id'] !== 'string' ||
        typeof obj['code'] !== 'string' ||
        !ERROR_CODES.includes(obj['code'] as ErrorCode) ||
        typeof obj['message'] !== 'string'
      ) {
        return { ok: false, code: 'bad_frame', message: 'Invalid error frame fields' };
      }
      return { ok: true, frame: parsed as ErrorFrame };
    }
    case 'cancel': {
      if (typeof obj['id'] !== 'string') {
        return { ok: false, code: 'bad_frame', message: 'Invalid cancel frame fields' };
      }
      return { ok: true, frame: parsed as CancelFrame };
    }
    case 'ping':
    case 'pong': {
      if (typeof obj['t'] !== 'number') {
        return { ok: false, code: 'bad_frame', message: 'Invalid ping/pong frame fields' };
      }
      return { ok: true, frame: parsed as PingFrame | PongFrame };
    }
    case 'bye': {
      if (typeof obj['reason'] !== 'string') {
        return { ok: false, code: 'bad_frame', message: 'Missing or invalid "reason"' };
      }
      return { ok: true, frame: parsed as ByeFrame };
    }
    case 'auth': {
      if (typeof obj['deviceKey'] !== 'string') {
        return { ok: false, code: 'bad_frame', message: 'Missing or invalid "deviceKey"' };
      }
      return { ok: true, frame: parsed as AuthFrame };
    }
    default:
      return { ok: false, code: 'bad_frame', message: `Unknown frame type: ${type}` };
  }
}
