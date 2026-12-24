import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { userPreferences } from '../../../db/schema';
import { activityChecksSettled } from '../../../middleware/activity';
import * as auth from '../../../middleware/auth';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { ChargeUnit, DistanceUnit, type UserPreferences, VolumeUnit } from '../../../types';
import {
  CURRENCY_AND_PHOTOS_OFF,
  disableReceiptDestination,
  pauseFirstCallBefore,
  photosOffReceiptsOff,
  reachedWithin,
  savedSettings,
  seedStorageDestinations,
} from '../../sync/__tests__/money-lock-fixtures';
import * as settingsRepository from '../repository';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Settings {
  unitPreferences: { distanceUnit: string; volumeUnit: string };
  locationEnabled: boolean;
}

const units = (volumeUnit: VolumeUnit) => ({
  distanceUnit: DistanceUnit.MILES,
  volumeUnit,
  chargeUnit: ChargeUnit.KWH,
});

async function staleSnapshotThen(
  commitLive: Partial<UserPreferences>,
  body: Record<string, unknown>
): Promise<Settings> {
  const stale = await repos().preferences.getOrCreate(ctx.user.id);
  await appContext()
    .asyncDb.update(userPreferences)
    .set(commitLive)
    .where(eq(userPreferences.userId, ctx.user.id));
  const snapshot = spyOn(auth, 'preferencesAtCheck').mockReturnValue(stale);
  try {
    const res = await ctx.authed('PUT', '/api/v1/settings', body);
    expect(res.status, await res.clone().text()).toBe(200);
  } finally {
    snapshot.mockRestore();
  }
  const read = await ctx.authed('GET', '/api/v1/settings');
  return (await json<{ data: Settings }>(read)).data;
}

describe('a settings PUT merges into the live row, not the permission snapshot', () => {
  test('a unit patch keeps a unit another request committed after the snapshot', async () => {
    await repos().preferences.getOrCreate(ctx.user.id);
    await repos().preferences.update(ctx.user.id, {
      unitPreferences: units(VolumeUnit.GALLONS_US),
    });
    const settings = await staleSnapshotThen(
      { unitPreferences: units(VolumeUnit.LITERS) },
      { unitPreferences: { distanceUnit: 'kilometers' } }
    );
    expect(settings.unitPreferences).toMatchObject({
      distanceUnit: 'kilometers',
      volumeUnit: 'liters',
    });
  });

  test('a location opt-out applies after another request turned location on', async () => {
    await repos().preferences.getOrCreate(ctx.user.id);
    const settings = await staleSnapshotThen({ locationEnabled: true }, { locationEnabled: false });
    expect(settings.locationEnabled).toBe(false);
  });

  test('a currency-only change takes the existing row from the snapshot, not a read before its transaction', async () => {
    await repos().preferences.getOrCreate(ctx.user.id);
    await activityChecksSettled();
    const preferences = repos().preferences;
    const order: string[] = [];
    const read = preferences.getOrCreate.bind(preferences);
    const change = settingsRepository.updatePreferencesWithCurrency;
    const spies = [
      spyOn(preferences, 'getOrCreate').mockImplementation((userId: string) => {
        order.push('read');
        return read(userId);
      }),
      spyOn(settingsRepository, 'updatePreferencesWithCurrency').mockImplementation(
        (...args: Parameters<typeof change>) => {
          order.push('currency change');
          return change(...args);
        }
      ),
    ];
    try {
      const res = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'EUR' });
      expect(res.status, await res.clone().text()).toBe(200);
      await activityChecksSettled();
      expect(order[0]).toBe('currency change');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('a settings PUT with a currency change merges into the row it locks', () => {
  async function changeWaitingFor(
    body: Record<string, unknown>,
    commitWhileWaiting: () => Promise<unknown>
  ): Promise<void> {
    await activityChecksSettled();
    const waiting = pauseFirstCallBefore(settingsRepository, 'updatePreferencesWithCurrency');
    try {
      const put = ctx.authed('PUT', '/api/v1/settings', body);
      expect(await reachedWithin(waiting.reached), 'the PUT reached its currency change').toBe(
        true
      );
      await commitWhileWaiting();
      waiting.resume();
      const res = await put;
      expect(res.status, await res.clone().text()).toBe(200);
      await activityChecksSettled();
    } finally {
      waiting.restore();
    }
  }

  test('a storage patch keeps a destination another request disabled while it waited', async () => {
    await seedStorageDestinations(ctx.user.id);
    await changeWaitingFor(CURRENCY_AND_PHOTOS_OFF, () => disableReceiptDestination(ctx.user.id));
    expect(await savedSettings(ctx.user.id)).toEqual({
      currencyUnit: 'JPY',
      storageConfig: photosOffReceiptsOff(),
    });
  });

  test('a unit patch keeps a unit another request committed while it waited', async () => {
    await repos().preferences.getOrCreate(ctx.user.id);
    await repos().preferences.update(ctx.user.id, {
      unitPreferences: units(VolumeUnit.GALLONS_US),
    });
    await changeWaitingFor(
      { currencyUnit: 'JPY', unitPreferences: { distanceUnit: 'kilometers' } },
      () => repos().preferences.update(ctx.user.id, { unitPreferences: units(VolumeUnit.LITERS) })
    );
    const read = await ctx.authed('GET', '/api/v1/settings');
    const settings = (await json<{ data: Settings & { currencyUnit: string } }>(read)).data;
    expect(settings.currencyUnit).toBe('JPY');
    expect(settings.unitPreferences).toMatchObject({
      distanceUnit: 'kilometers',
      volumeUnit: 'liters',
    });
  });
});
