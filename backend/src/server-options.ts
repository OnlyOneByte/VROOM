import { app, MAX_REQUEST_BODY_SIZE } from './app';
import { CONFIG } from './config';
import { SERVER_IDLE_TIMEOUT_SECONDS } from './utils/timeout';

export const serverOptions = {
  port: CONFIG.server.port,
  hostname: CONFIG.server.host,
  idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS,
  maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
  fetch: app.fetch,
};
