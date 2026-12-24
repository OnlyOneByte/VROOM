import { Hono } from 'hono';
import { errorHandler, optionalAuth } from '../../../../middleware';
import { routeGuard } from '../../../../permissions/route-guard';
import { routes as odometerRoutes } from './odometer-routes';
import { routes as tripRoutes } from './trip-routes';

export function referenceApp(): Hono {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/api/*', optionalAuth);
  app.use('/api/*', routeGuard);
  app.route('/api/v1/odometer', odometerRoutes);
  app.route('/api/v1/trips', tripRoutes);
  return app;
}
