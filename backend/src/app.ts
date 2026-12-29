import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { csrf } from 'hono/csrf';
import { logger as honoLogger } from 'hono/logger';
import { prettyJSON } from 'hono/pretty-json';
import { secureHeaders } from 'hono/secure-headers';
import { adminHealthRoutes } from './api/admin/health';
import { adminServerSettingsRoutes } from './api/admin/server-settings';
import { adminUserRoutes } from './api/admin/users';
import { routes as analyticsRoutes } from './api/analytics/routes';
import { routes as assistantRoutes } from './api/assistant/routes';
import { auditRoutes } from './api/audit/audit-routes';
import { adminDeletionRoutes } from './api/auth/admin-deletion-routes';
import { routes as authRoutes } from './api/auth/routes';
import { INSTALLED_APP_HEADER } from './api/auth/session-details';
import { redactFeedTokens } from './api/calendar/feed-token-redaction';
import { routes as calendarRoutes } from './api/calendar/routes';
import { routes as communityRoutes } from './api/community/routes';
import { routes as expenseRoutes } from './api/expenses/routes';
import { routes as financingRoutes } from './api/financing/routes';
import { insuranceDetailsRoutes } from './api/insurance/details-routes';
import { routes as insuranceRoutes } from './api/insurance/routes';
import { routes as locationRoutes } from './api/location/routes';
import { routes as odometerRoutes } from './api/odometer/routes';
import { routes as photoReceiptDraftRoutes } from './api/photos/receipt-drafts-route';
import { routes as photoRoutes } from './api/photos/routes';
import { routes as providerRoutes } from './api/providers/routes';
import { routes as receiptRoutes } from './api/providers/vlm-routes';
import { routes as pushRoutes } from './api/push/routes';
import { routes as reminderRoutes } from './api/reminders/routes';
import { assignmentRoutes, overrideRoutes, roleRoutes } from './api/roles/routes';
import { routes as settingsRoutes } from './api/settings/routes';
import { routes as shareRoutes } from './api/shares/routes';
import { signupRoutes } from './api/signup/routes';
import {
  LARGEST_BACKUP_ANY_SERVER_MAKES,
  RESTORE_MAX_BODY_SIZE,
  RESTORE_PART_PATH,
  restoreBodyLimit,
  restorePartBodyLimit,
} from './api/sync/restore-body-limit';
import { routes as syncRoutes } from './api/sync/routes';
import { routes as transferRoutes } from './api/transfers/routes';
import { tripDraftRoutes } from './api/trips/draft-routes';
import { routes as tripRoutes } from './api/trips/routes';
import { routes as vehicleRoutes } from './api/vehicles/routes';
import { checkDatabaseHealth } from './boot';
import { CONFIG } from './config';
import { createErrorResponse, NotFoundError } from './errors';
import { activityTracker, bodyLimit, errorHandler, optionalAuth } from './middleware';
import { QUEUED_FOR_HEADER } from './middleware/auth';
import { globalRateLimiter, signedOutAbuseLimiter } from './middleware/rate-limit';
import { isDeferrableCheck } from './permissions/authorize';
import {
  defersSession,
  registerDeferredSessionRoutes,
  routeGuard,
} from './permissions/route-guard';
import { redactRequestLine } from './utils/log-redaction';
import { logger } from './utils/logger';

const app = new Hono();

app.onError(errorHandler);

export const GLOBAL_MAX_BODY_SIZE = 10 * 1024 * 1024;

// A route-level bodyLimit can only tighten the global cap, which runs first, so exemptions live here.
const largerBodyLimits = new Map([
  ['/api/v1/sync/restore/from-backup', restoreBodyLimit],
  ['/api/sync/restore/from-backup', restoreBodyLimit],
]);

export const MAX_REQUEST_BODY_SIZE = Math.max(
  GLOBAL_MAX_BODY_SIZE,
  RESTORE_MAX_BODY_SIZE,
  LARGEST_BACKUP_ANY_SERVER_MAKES
);

const globalBodyLimit = bodyLimit({
  maxSize: GLOBAL_MAX_BODY_SIZE,
  message: 'Request body too large',
});

app.use('/api/*', compress());

const bodyLimitFor = (path: string) =>
  largerBodyLimits.get(path) ??
  (RESTORE_PART_PATH.test(path) ? restorePartBodyLimit : globalBodyLimit);

app.use('*', (c, next) => bodyLimitFor(c.req.path)(c, next));

app.use('/api/*', async (c, next) => {
  await next();
  if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'private, no-store');
});

app.use('/api/v1/calendar/feed/:file', async (c, next) => {
  await next();
  c.res.headers.set('Referrer-Policy', 'no-referrer');
});

app.use(
  '*',
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
    },
    xFrameOptions: 'DENY',
    xContentTypeOptions: 'nosniff',
    referrerPolicy: 'strict-origin-when-cross-origin',
    strictTransportSecurity: 'max-age=31536000; includeSubDomains',
    crossOriginResourcePolicy: 'cross-origin',
  })
);

app.use('/api/*', optionalAuth);

app.use('/api/*', routeGuard);

app.use('*', (c, next) =>
  defersSession(c) ? signedOutAbuseLimiter(c, next) : globalRateLimiter(c, next)
);

app.use(
  '*',
  cors({
    origin: CONFIG.cors.origins,
    credentials: true,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'Prefer',
      INSTALLED_APP_HEADER,
      QUEUED_FOR_HEADER,
    ],
  })
);

app.use(
  '*',
  csrf({
    origin: CONFIG.cors.origins,
  })
);

app.use(
  '*',
  honoLogger((line, ...rest) => console.log(redactRequestLine(line), ...rest))
);

if (CONFIG.env === 'development') {
  app.use('*', prettyJSON());
}

app.use('*', activityTracker);

app.get('/health', async (c) => {
  const healthy = await checkDatabaseHealth();
  return c.json(
    {
      status: healthy ? 'ok' : 'unavailable',
      timestamp: new Date().toISOString(),
      version: CONFIG.version,
    },
    healthy ? 200 : 503
  );
});

app.route('/api/v1/auth', authRoutes);
app.route('/api/v1/vehicles', vehicleRoutes);
app.route('/api/v1/financing', financingRoutes);
app.route('/api/v1/expenses', expenseRoutes);
app.route('/api/v1/insurance', insuranceDetailsRoutes);
app.route('/api/v1/insurance', insuranceRoutes);
app.route('/api/v1/odometer', odometerRoutes);
// Must precede the generic photo routes, or /:entityType/:entityId matches /receipt-drafts first.
app.route('/api/v1/photos', photoReceiptDraftRoutes);
app.route('/api/v1/photos', photoRoutes);
app.route('/api/v1/providers', providerRoutes);
app.route('/api/v1/receipts', receiptRoutes);
app.route('/api/v1/assistant', assistantRoutes);
app.route('/api/v1/settings', settingsRoutes);
app.route('/api/v1/sync', syncRoutes);
app.route('/api/v1/analytics', analyticsRoutes);
app.route('/api/v1/community', communityRoutes);
app.route('/api/v1/reminders', reminderRoutes);
app.route('/api/v1/trips/active', tripDraftRoutes);
app.route('/api/v1/trips', tripRoutes);
app.route('/api/v1/location', locationRoutes);
app.route('/api/v1/shares', shareRoutes);
app.route('/api/v1/transfers', transferRoutes);
app.route('/api/v1/roles', roleRoutes);
app.route('/api/v1/role-assignments', assignmentRoutes);
app.route('/api/v1/overrides', overrideRoutes);
app.route('/api/v1/push', pushRoutes);
app.route('/api/v1/calendar', calendarRoutes);
app.route('/api/v1/admin', signupRoutes);
app.route('/api/v1/admin', auditRoutes);
app.route('/api/v1/admin', adminUserRoutes);
app.route('/api/v1/admin/users', adminDeletionRoutes);
app.route('/api/v1/admin', adminHealthRoutes);
app.route('/api/v1/admin', adminServerSettingsRoutes);

app.use('/api/*', async (c, next) => {
  const path = c.req.path;

  if (/^\/api\/v\d+(\/|$)/.test(path) || path === '/api') {
    return next();
  }

  if (/calendar|%|[\p{Cc}\s]/iu.test(path)) throw new NotFoundError();

  const newPath = path.replace('/api/', '/api/v1/');
  logger.debug('Redirecting to versioned API', {
    from: redactFeedTokens(path),
    to: redactFeedTokens(newPath),
  });
  return c.redirect(newPath, 308);
});

app.get('/api', (c) => {
  return c.json({
    message: 'VROOM Car Tracker API',
    version: CONFIG.version,
    apiVersion: 'v1',
    deprecation: {
      message: 'Unversioned endpoints (/api/*) are deprecated and will redirect to /api/v1/*',
      recommendation: 'Please update your client to use versioned endpoints (/api/v1/*)',
    },
  });
});

app.notFound((c) =>
  c.json(
    createErrorResponse('NotFoundError', 'The requested endpoint does not exist', {
      path: c.req.path,
    }),
    404
  )
);

registerDeferredSessionRoutes(app.routes, isDeferrableCheck);

export { app };
