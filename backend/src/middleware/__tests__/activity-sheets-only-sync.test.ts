import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../app-context';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../test-helpers/http-client';
import { logger } from '../../utils/logger';
import { activityChecksSettled } from '../activity';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function seedProvider(id: string, displayName: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES (?, ?, 'storage', 'google-drive', ?, '', 'active')`,
    [id, ctx.user.id, displayName]
  );
}

describe('activityTracker arms the inactivity timer for a Sheets-only-sync provider', () => {
  test('a Sheets-only provider (enabled:false, sheetsSyncEnabled:true) + syncOnInactivity → recordActivity fires', async () => {
    await seedProvider('drive-sheets', 'Drive (Sheets only)');

    const put = await ctx.authed('PUT', '/api/v1/settings', {
      syncOnInactivity: true,
      syncInactivityMinutes: 30,
      backupConfig: {
        providers: {
          'drive-sheets': {
            enabled: false,
            folderPath: '/Backups/sheets',
            retentionCount: 7,
            sheetsSyncEnabled: true,
          },
        },
      },
    });
    expect(put.status, await put.text()).toBeLessThan(300);

    const { activityTracker: userActivityTracker } = await import(
      '../../api/sync/activity-tracker'
    );
    const spy = spyOn(userActivityTracker, 'recordActivity');
    try {
      const write = await ctx.authed('POST', '/api/v1/vehicles', {
        make: 'Honda',
        model: 'X',
        year: 2021,
      });
      const body = await json<{ success: boolean }>(write);
      expect(write.status, JSON.stringify(body)).toBeLessThan(300);

      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls[0]?.[0]).toBe(ctx.user.id);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the backup check after a write', () => {
  const expenseWrite = async () => {
    const vehicle = await ctx.authed('POST', '/api/v1/vehicles', {
      make: 'Honda',
      model: 'X',
      year: 2021,
    });
    const vehicleId = (await json<{ data: { id: string } }>(vehicle)).data.id;
    return () =>
      ctx.app.request('/api/v1/expenses', {
        method: 'POST',
        headers: {
          Cookie: ctx.cookie,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          vehicleId,
          category: 'maintenance',
          expenseAmount: 12,
          date: '2024-03-01T00:00:00.000Z',
        }),
      });
  };

  test('runs for an expense write without holding the response', async () => {
    const send = await expenseWrite();
    const preferences = repos().preferences;
    const getOrCreate = preferences.getOrCreate.bind(preferences);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = spyOn(preferences, 'getOrCreate').mockImplementation(async (userId: string) => {
      await gate;
      return getOrCreate(userId);
    });
    try {
      const res = await send();
      expect(res.status).toBe(201);
      expect(spy).toHaveBeenCalledWith(ctx.user.id);
      release();
      await activityChecksSettled();
    } finally {
      release();
      spy.mockRestore();
    }
  });

  test('logs a failed check instead of failing the write', async () => {
    const send = await expenseWrite();
    const failure = new Error('preferences unavailable');
    const spy = spyOn(repos().preferences, 'getOrCreate').mockRejectedValue(failure);
    const logged = spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      const res = await send();
      expect(res.status).toBe(201);
      await activityChecksSettled();
      expect(logged).toHaveBeenCalledWith('Activity tracking failed', {
        userId: ctx.user.id,
        error: failure,
      });
    } finally {
      logged.mockRestore();
      spy.mockRestore();
    }
  });
});
