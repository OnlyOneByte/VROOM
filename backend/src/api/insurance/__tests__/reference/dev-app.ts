import { Hono } from 'hono';
import { errorHandler, optionalAuth } from '../../../../middleware';
import { routeGuard } from '../../../../permissions/route-guard';
import { routes } from './dev-routes';

export const devApp = new Hono();
devApp.onError(errorHandler);
devApp.use('/api/*', optionalAuth);
devApp.use('/api/*', routeGuard);
devApp.route('/api/v1/insurance', routes);
