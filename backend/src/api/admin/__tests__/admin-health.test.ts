import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { userProviders } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import {
  jobStatuses,
  markJobRun,
  markJobStarted,
  resetJobStatusesForTest,
} from '../../../utils/job-status';
import { logger } from '../../../utils/logger';
import { DEMO_USER_ID } from '../../auth/demo-account';
import { purgeExpiredSessions } from '../../auth/session-purge';
import { refreshSafely } from '../../community/aggregator';
import { processBatch, type SyncWorkerDeps } from '../../providers/sync-worker';

type CommunityStatsRepository = Parameters<typeof refreshSafely>[0];

const statusOf = (name: string) => jobStatuses().find((job) => job.name === name);

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  resetJobStatusesForTest();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  resetJobStatusesForTest();
  return ctx.close();
});

type Health = {
  version: string;
  uptimeSeconds: number;
  database: string;
  signIn: { id: string; displayName: string }[];
  providers: { domain: string; type: string; label: string; status: string; n: number }[];
  jobs: { name: string; running: boolean; lastRunAt: string | null; lastOk: boolean | null }[];
};

async function health(): Promise<{ data: Health; raw: string }> {
  const res = await ctx.authed('GET', '/api/v1/admin/health');
  expect(res.status).toBe(200);
  const raw = await res.text();
  return { data: (JSON.parse(raw) as { data: Health }).data, raw };
}

describe('server health', () => {
  test('reports version, database, uptime and every job', async () => {
    markJobStarted('reminders');
    markJobRun('reminders', true);
    markJobRun('community_stats', false);
    const { data } = await health();
    expect(Object.keys(data).sort()).toEqual(
      ['database', 'jobs', 'providers', 'signIn', 'uptimeSeconds', 'version'].sort()
    );
    expect(data.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(['sqlite', 'postgres']).toContain(data.database);
    expect(data.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(data.jobs.map((job) => job.name)).toEqual([
      'reminders',
      'session_cleanup',
      'photo_sync',
      'community_stats',
      'community_collector',
    ]);
    expect(data.jobs[0]).toMatchObject({ running: true, lastOk: true });
    expect(data.jobs[0]?.lastRunAt).not.toBeNull();
    expect(data.jobs[1]).toEqual({
      name: 'session_cleanup',
      running: false,
      lastRunAt: null,
      lastOk: null,
    });
    expect(data.jobs[3]).toMatchObject({ lastOk: false });
  });

  test('counts connected providers by kind and status, without saying whose they are', async () => {
    const member = await createInvitee(ctx, 'health-member');
    const db = appContext().asyncDb;
    await ctx.sql.run(
      'INSERT INTO users (id, email, display_name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      [DEMO_USER_ID, 'demo@example.com', 'Demo']
    );
    const storage = (userId: string, status: string, displayName: string) => ({
      userId,
      domain: 'storage',
      providerType: 'webdav',
      displayName,
      credentials: 'secret-token-value',
      status,
    });
    await db
      .insert(userProviders)
      .values([
        storage(ctx.user.id, 'active', 'Home NAS'),
        storage(member.id, 'active', 'Office NAS'),
        storage(member.id, 'error', 'Old NAS'),
        storage(DEMO_USER_ID, 'active', 'Demo NAS'),
        { ...storage(member.id, 'active', 'GitHub NAS'), domain: 'auth', providerType: 'github' },
      ]);
    const { data, raw } = await health();
    expect(data.providers).toEqual([
      { domain: 'storage', type: 'webdav', label: 'WebDAV', status: 'active', n: 2 },
      { domain: 'storage', type: 'webdav', label: 'WebDAV', status: 'error', n: 1 },
    ]);
    for (const text of [ctx.user.id, member.id, member.email, 'NAS', 'secret-token-value']) {
      expect(raw).not.toContain(text);
    }
  });

  test('each job records whether its own run worked', async () => {
    const quiet = spyOn(logger, 'error').mockImplementation(() => {});
    try {
      const refs = (findPendingOrFailed: () => Promise<never[]>) =>
        ({
          photoRefRepository: { findPendingOrFailed },
        }) as unknown as SyncWorkerDeps;
      await processBatch(refs(() => Promise.reject(new Error('locked'))));
      expect(statusOf('photo_sync')).toMatchObject({ lastOk: false });
      await processBatch(refs(() => Promise.resolve([])));
      expect(statusOf('photo_sync')).toMatchObject({ lastOk: true });

      await refreshSafely({
        lastRefreshedAt: () => Promise.reject(new Error('locked')),
        refreshScope: () => Promise.reject(new Error('locked')),
      } as unknown as CommunityStatsRepository);
      expect(statusOf('community_stats')).toMatchObject({ lastOk: false });

      await purgeExpiredSessions();
      expect(statusOf('session_cleanup')).toMatchObject({ lastOk: true });
      expect(statusOf('session_cleanup')?.lastRunAt).not.toBeNull();
    } finally {
      quiet.mockRestore();
    }
  });

  test('is only for those who may see server health', async () => {
    const member = await createInvitee(ctx, 'health-plain');
    expect((await member.request('GET', '/api/v1/admin/health')).status).toBe(403);
    expect((await ctx.anon('GET', '/api/v1/admin/health')).status).toBe(401);
  });
});
