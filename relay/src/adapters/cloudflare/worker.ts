export { SessionObject } from './session-object.js';

export default {
  async fetch(request: Request, env: any, _ctx: ExecutionContext): Promise<Response> {
    const id = env.SESSION_OBJECT.idFromName('owner');
    const stub = env.SESSION_OBJECT.get(id);
    return stub.fetch(request);
  }
};
