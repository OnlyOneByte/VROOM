import { spyOn } from 'bun:test';
import { Hono } from 'hono';
import { errorHandler, optionalAuth } from '../../../../middleware';
import { DEFERRED_SESSION_ROUTES, routeGuard } from '../../../../permissions/route-guard';
import { devReminderRoutes } from './dev-reminder-routes';

export interface Server {
  request(path: string, init?: RequestInit): Response | Promise<Response>;
}

export function devApp(): Server {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/api/*', optionalAuth);
  app.use('/api/*', routeGuard);
  app.route('/api/v1/reminders', devReminderRoutes);
  return {
    async request(path, init) {
      const sessionFirst = spyOn(DEFERRED_SESSION_ROUTES as Set<string>, 'has').mockReturnValue(
        false
      );
      try {
        return await app.request(path, init);
      } finally {
        sessionFirst.mockRestore();
      }
    },
  };
}
