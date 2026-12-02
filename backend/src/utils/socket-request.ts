import type { Server } from 'bun';
import type { Context } from 'hono';

type SocketServer = Partial<Pick<Server<unknown>, 'requestIP' | 'timeout'>>;

const requestBunCreated = new WeakMap<Context, Request>();

export function keepRequestBunCreated(c: Context): void {
  if (!requestBunCreated.has(c)) requestBunCreated.set(c, c.req.raw);
}

export function socketRequest(c: Context): Request {
  return requestBunCreated.get(c) ?? c.req.raw;
}

export function bunServer(c: Context): SocketServer | undefined {
  const env = c.env as ({ server?: SocketServer } & SocketServer) | undefined;
  if (!env || typeof env !== 'object') return undefined;
  return 'server' in env ? env.server : env;
}
