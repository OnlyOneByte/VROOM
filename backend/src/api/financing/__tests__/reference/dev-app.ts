import { Hono } from 'hono';
import { errorHandler, optionalAuth } from '../../../../middleware';
import { routeGuard } from '../../../../permissions/route-guard';
import { routes } from './dev-routes';

export const REFERENCE_COMMIT = '23d1ec19cfee5d9d7b63b754a18915a82c75f298';

export function financingApp(financingRoutes: Hono): Hono {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/api/*', optionalAuth);
  app.use('/api/*', routeGuard);
  app.route('/api/v1/financing', financingRoutes);
  return app;
}

export const devApp = financingApp(routes);
