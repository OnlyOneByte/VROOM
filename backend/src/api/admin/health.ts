import { and, count, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../app-context';
import { CONFIG } from '../../config';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { userProviders } from '../../db/schema';
import { requireAuth } from '../../middleware';
import { authorize, serverResource } from '../../permissions/authorize';
import { jobStatuses } from '../../utils/job-status';
import { DEMO_USER_ID } from '../auth/demo-account';
import { ensureSignInProvidersDiscovered, getEnabledProviders } from '../auth/providers/registry';

const STARTED_AT = Date.now();

async function providerCounts() {
  const rows = await appContext()
    .asyncDb.select({
      domain: userProviders.domain,
      type: userProviders.providerType,
      status: userProviders.status,
      n: count(),
    })
    .from(userProviders)
    .where(and(ne(userProviders.userId, DEMO_USER_ID), ne(userProviders.domain, 'auth')))
    .groupBy(userProviders.domain, userProviders.providerType, userProviders.status)
    .orderBy(userProviders.domain, userProviders.providerType, userProviders.status);
  return rows.map((row) => ({ ...row, n: Number(row.n) }));
}

export const adminHealthRoutes = new Hono();
adminHealthRoutes.use('*', requireAuth);

adminHealthRoutes.get('/health', authorize(serverResource), async (c) => {
  await ensureSignInProvidersDiscovered();
  return c.json({
    success: true,
    data: {
      version: CONFIG.version,
      uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
      database: ACTIVE_DIALECT === 'pg' ? 'postgres' : 'sqlite',
      signIn: getEnabledProviders().map((provider) => ({
        id: provider.id,
        displayName: provider.displayName,
      })),
      providers: await providerCounts(),
      jobs: jobStatuses(),
    },
  });
});
