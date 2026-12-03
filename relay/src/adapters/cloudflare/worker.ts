import { handle } from '../../core/router.js';
import { Ports, RelayConfig } from '../../core/ports.js';
import { DEFAULT_TOOLS } from '../../core/mcp.js';
import { CallFrame, ResultFrame, ErrorFrame } from '@codebridge/shared';

export { SessionObject } from './session-object.js';

class WorkerPorts implements Ports {
  config: RelayConfig = {
    devDeviceKey: 'dev-secret-key',
    tokenSecret: 'default-token-secret-change-me',
    allowedRedirectHosts: ['localhost', '127.0.0.1'],
  };
  store = {
    get: () => null,
    set: () => {},
    delete: () => {},
  };
  isOnline(): boolean { return false; }
  cachedTools() { return DEFAULT_TOOLS; }
  now() { return Date.now(); }
  randomId(prefix: string) { return prefix + Math.random().toString(16).substring(2, 10); }
  audit() {}
  async forward(call: CallFrame): Promise<ResultFrame | ErrorFrame> {
    return {
      type: 'error',
      v: 1,
      id: call.id,
      code: 'offline',
      message: 'Worker fetch handler cannot forward directly; request routed to SessionObject required.',
    };
  }
}

export default {
  async fetch(request: Request, env: any, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/connect' || path === '/mcp') {
      const id = env.SESSION_OBJECT.idFromName('owner');
      const stub = env.SESSION_OBJECT.get(id);
      return stub.fetch(request);
    }

    const ports = new WorkerPorts();
    if (env.DEVICE_KEY_HASH) ports.config.deviceKeyHash = env.DEVICE_KEY_HASH;
    if (env.DEV_DEVICE_KEY) ports.config.devDeviceKey = env.DEV_DEVICE_KEY;
    if (env.TOKEN_SECRET) ports.config.tokenSecret = env.TOKEN_SECRET;
    if (env.OWNER_PASS_HASH) ports.config.ownerPassHash = env.OWNER_PASS_HASH;
    if (env.ALLOWED_REDIRECT_HOSTS) {
      ports.config.allowedRedirectHosts = env.ALLOWED_REDIRECT_HOSTS.split(',');
    }

    const res = await handle(request, ports);
    if (res.status === 404 && path !== '/health') {
      const id = env.SESSION_OBJECT.idFromName('owner');
      const stub = env.SESSION_OBJECT.get(id);
      return stub.fetch(request);
    }
    return res;
  }
};
