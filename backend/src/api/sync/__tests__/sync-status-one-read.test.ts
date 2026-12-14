import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Status {
  backupEnabled: boolean;
  sheetsSyncEnabled: boolean;
  providerNeedsAttention: boolean;
  syncOnInactivity: boolean;
  syncInactivityMinutes: number;
  lastSyncDate: string | null;
  lastBackupDate: string | null;
}

async function status(): Promise<Status> {
  const res = await ctx.authed('GET', '/api/v1/sync/status');
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Status>>(res)).data;
}

async function rowCount(table: string): Promise<number> {
  const row = await ctx.sql.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`,
    [ctx.user.id]
  );
  return Number(row?.n ?? 0);
}

describe('GET /api/v1/sync/status on a first visit', () => {
  test('creates the missing settings and sync rows and reports the defaults', async () => {
    await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [ctx.user.id]);
    await ctx.sql.run('DELETE FROM sync_state WHERE user_id = ?', [ctx.user.id]);

    const first = await status();
    expect(first).toMatchObject({
      backupEnabled: false,
      sheetsSyncEnabled: false,
      providerNeedsAttention: false,
      syncOnInactivity: true,
      syncInactivityMinutes: 5,
      lastSyncDate: null,
      lastBackupDate: null,
    });
    expect(await rowCount('user_preferences')).toBe(1);
    expect(await rowCount('sync_state')).toBe(1);
    expect(await status()).toEqual(first);
  });

  test('reads saved settings and sync dates as they are stored', async () => {
    const synced = 1717200000;
    await ctx.sql.run(
      'INSERT INTO user_preferences (user_id, sync_on_inactivity, sync_inactivity_minutes) VALUES (?, FALSE, 15) ON CONFLICT (user_id) DO UPDATE SET sync_on_inactivity = FALSE, sync_inactivity_minutes = 15',
      [ctx.user.id]
    );
    await ctx.sql.run(
      'INSERT INTO sync_state (user_id, last_sync_date) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET last_sync_date = excluded.last_sync_date',
      [ctx.user.id, synced]
    );
    expect(await status()).toMatchObject({
      syncOnInactivity: false,
      syncInactivityMinutes: 15,
      lastSyncDate: new Date(synced * 1000).toISOString(),
    });
  });
});
