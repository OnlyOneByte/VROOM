import { Hono } from 'hono';
import { errorHandler, optionalAuth } from '../../../../middleware';
import { routeGuard } from '../../../../permissions/route-guard';
import { routes } from './routes';

export function referenceApp(): Hono {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/api/*', optionalAuth);
  app.use('/api/*', routeGuard);
  app.route('/api/v1/analytics', routes);
  return app;
}
