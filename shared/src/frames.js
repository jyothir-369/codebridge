import { FRAME_MAX_BYTES } from './limits.js';
const ERROR_CODES = [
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
export function encodeFrame(frame) {
    const json = JSON.stringify(frame);
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > FRAME_MAX_BYTES) {
        throw new Error(`Frame exceeds maximum size of ${FRAME_MAX_BYTES} bytes`);
    }
    return json;
}
export function decodeFrame(raw) {
    const buffer = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
    if (buffer.length > FRAME_MAX_BYTES) {
        return { ok: false, code: 'too_large', message: `Frame exceeds max size ${FRAME_MAX_BYTES}` };
    }
    let parsed;
    try {
        parsed = JSON.parse(buffer.toString('utf8'));
    }
    catch {
        return { ok: false, code: 'bad_frame', message: 'Invalid JSON' };
    }
    if (!parsed || typeof parsed !== 'object') {
        return { ok: false, code: 'bad_frame', message: 'Frame must be a JSON object' };
    }
    const obj = parsed;
    if (typeof obj['v'] !== 'number') {
        return { ok: false, code: 'bad_frame', message: 'Missing or invalid version "v"' };
    }
    const type = obj['type'];
    if (typeof type !== 'string') {
        return { ok: false, code: 'bad_frame', message: 'Missing or invalid frame "type"' };
    }
    switch (type) {
        case 'hello': {
            if (typeof obj['device'] !== 'string' ||
                typeof obj['extVersion'] !== 'string' ||
                !Array.isArray(obj['projects'])) {
                return { ok: false, code: 'bad_frame', message: 'Invalid hello frame fields' };
            }
            for (const p of obj['projects']) {
                if (!p || typeof p !== 'object' || typeof p.id !== 'string' || typeof p.name !== 'string') {
                    return { ok: false, code: 'bad_frame', message: 'Invalid project entry in hello frame' };
                }
            }
            return { ok: true, frame: parsed };
        }
        case 'welcome': {
            if (typeof obj['session'] !== 'string' || typeof obj['heartbeatMs'] !== 'number') {
                return { ok: false, code: 'bad_frame', message: 'Invalid welcome frame fields' };
            }
            return { ok: true, frame: parsed };
        }
        case 'call': {
            if (typeof obj['id'] !== 'string' ||
                typeof obj['tool'] !== 'string' ||
                !obj['args'] ||
                typeof obj['args'] !== 'object' ||
                typeof obj['deadlineMs'] !== 'number') {
                return { ok: false, code: 'bad_frame', message: 'Invalid call frame fields' };
            }
            return { ok: true, frame: parsed };
        }
        case 'result': {
            if (typeof obj['id'] !== 'string' || obj['ok'] !== true || !('data' in obj)) {
                return { ok: false, code: 'bad_frame', message: 'Invalid result frame fields' };
            }
            return { ok: true, frame: parsed };
        }
        case 'chunk': {
            if (typeof obj['id'] !== 'string' ||
                typeof obj['seq'] !== 'number' ||
                typeof obj['total'] !== 'number' ||
                typeof obj['data'] !== 'string') {
                return { ok: false, code: 'bad_frame', message: 'Invalid chunk frame fields' };
            }
            return { ok: true, frame: parsed };
        }
        case 'error': {
            if (typeof obj['id'] !== 'string' ||
                typeof obj['code'] !== 'string' ||
                !ERROR_CODES.includes(obj['code']) ||
                typeof obj['message'] !== 'string') {
                return { ok: false, code: 'bad_frame', message: 'Invalid error frame fields' };
            }
            return { ok: true, frame: parsed };
        }
        case 'cancel': {
            if (typeof obj['id'] !== 'string') {
                return { ok: false, code: 'bad_frame', message: 'Invalid cancel frame fields' };
            }
            return { ok: true, frame: parsed };
        }
        case 'ping':
        case 'pong': {
            if (typeof obj['t'] !== 'number') {
                return { ok: false, code: 'bad_frame', message: 'Invalid ping/pong frame fields' };
            }
            return { ok: true, frame: parsed };
        }
        case 'bye': {
            if (typeof obj['reason'] !== 'string') {
                return { ok: false, code: 'bad_frame', message: 'Invalid bye frame fields' };
            }
            return { ok: true, frame: parsed };
        }
        default:
            return { ok: false, code: 'bad_frame', message: `Unknown frame type: ${type}` };
    }
}
//# sourceMappingURL=frames.js.map