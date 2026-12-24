import { Hono } from 'hono';
import { errorHandler } from '../../../../middleware';
import { routes } from './routes';

const ANALYTICS = '/api/v1/analytics';

const servesAnalytics = (path: string) => path === ANALYTICS || path.startsWith(`${ANALYTICS}/`);

export function referenceApp(live: Hono): Hono {
  const app = new Hono();
  app.onError(errorHandler);
  let mounted = false;
  for (const route of live.routes) {
    if (!servesAnalytics(route.path)) {
      app.on(route.method, route.path, route.handler);
    } else if (!mounted) {
      app.route(ANALYTICS, routes);
      mounted = true;
    }
  }
  if (!mounted) throw new Error(`The live app serves nothing under ${ANALYTICS}`);
  return app;
}
