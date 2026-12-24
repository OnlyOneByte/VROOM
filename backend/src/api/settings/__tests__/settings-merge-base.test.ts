import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { activityChecksSettled } from '../../../middleware/activity';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { ChargeUnit, DistanceUnit, VolumeUnit } from '../../../types';
import {
  CURRENCY_AND_BACKUP_PUT,
  changeLlmDefault,
  deletePhotoProvider,
  disableReceiptDestination,
  GEO_AND_LLM_DEFAULTS,
  MIXED_CURRENCY_PUT,
  PHOTO_BACKUP,
  PHOTO_PROVIDER,
  pauseFirstCallAfter,
  pauseFirstCallBefore,
  photosOffReceiptsOff,
  reachedWithin,
  savedProviderSettings,
  savedSettings,
  seedDefaultProviders,
  seedStorageDestinations,
  setCurrency,
} from '../../sync/__tests__/money-lock-fixtures';
import * as currencyRescale from '../currency-rescale';
import * as settingsRepository from '../repository';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Settings {
  currencyUnit: string;
  unitPreferences: { distanceUnit: string; volumeUnit: string };
}

const units = (volumeUnit: VolumeUnit) => ({
  distanceUnit: DistanceUnit.MILES,
  volumeUnit,
  chargeUnit: ChargeUnit.KWH,
});

type Hold = ReturnType<typeof pauseFirstCallBefore>;

async function putHeldAt(
  hold: Hold,
  body: Record<string, unknown>,
  whileHeld: () => Promise<unknown>
): Promise<void> {
  try {
    const put = ctx.authed('PUT', '/api/v1/settings', body);
    expect(await reachedWithin(hold.reached), 'the PUT reached its currency change').toBe(true);
    await whileHeld();
    hold.resume();
    const res = await put;
    expect(res.status, await res.clone().text()).toBe(200);
    await activityChecksSettled();
  } finally {
    hold.restore();
  }
}

async function changeWaitingFor(
  body: Record<string, unknown>,
  commitWhileWaiting: () => Promise<unknown>
): Promise<void> {
  await activityChecksSettled();
  const waiting = pauseFirstCallBefore(settingsRepository, 'updatePreferencesWithCurrency');
  await putHeldAt(waiting, body, commitWhileWaiting);
}

async function seedMixedAccount(): Promise<void> {
  await seedStorageDestinations(ctx.user.id);
  await seedDefaultProviders(ctx.user.id);
}

describe.skipIf(ACTIVE_DIALECT !== 'pg')(
  'on Postgres, a settings PUT with a currency change applies every field to the row it locks',
  () => {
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

    test('a mixed patch keeps a destination and a provider default another request changed while it waited', async () => {
      await seedMixedAccount();
      await changeWaitingFor(MIXED_CURRENCY_PUT, async () => {
        await disableReceiptDestination(ctx.user.id);
        await changeLlmDefault(ctx.user.id);
      });
      expect(await savedSettings(ctx.user.id)).toEqual({
        currencyUnit: 'JPY',
        storageConfig: photosOffReceiptsOff(),
      });
      const saved = await savedProviderSettings(ctx.user.id);
      expect(saved.providerDefaults).toEqual(GEO_AND_LLM_DEFAULTS);
      expect(saved.backupConfig).toMatchObject(PHOTO_BACKUP);
    });

    test('provider defaults and backup settings are saved when the currency transaction commits, not after it', async () => {
      await seedMixedAccount();
      await changeLlmDefault(ctx.user.id);
      await activityChecksSettled();
      const committed = pauseFirstCallAfter(settingsRepository, 'updatePreferencesWithCurrency');
      let atCommit: Awaited<ReturnType<typeof savedProviderSettings>> | undefined;
      await putHeldAt(committed, MIXED_CURRENCY_PUT, async () => {
        atCommit = await savedProviderSettings(ctx.user.id);
      });
      expect(atCommit?.providerDefaults).toEqual(GEO_AND_LLM_DEFAULTS);
      expect(atCommit?.backupConfig).toMatchObject(PHOTO_BACKUP);
    });

    test('a backup entry for a storage provider deleted after the ownership check is dropped by the live check in the locked transaction', async () => {
      await seedStorageDestinations(ctx.user.id);
      await setCurrency(ctx.user.id, 'USD');
      await activityChecksSettled();
      const preferences = repos().preferences;
      const liveCheck = preferences.liveBackupProviders.bind(preferences);
      const rescale = currencyRescale.rescaleOwnedMoney;
      const order: string[] = [];
      const spies = [
        spyOn(currencyRescale, 'rescaleOwnedMoney').mockImplementation(async (...args) => {
          order.push('rescale');
          await rescale(...args);
        }),
        spyOn(preferences, 'liveBackupProviders').mockImplementation(async (...args) => {
          order.push('live check');
          await deletePhotoProvider();
          return liveCheck(...args);
        }),
      ];
      try {
        const res = await ctx.authed('PUT', '/api/v1/settings', CURRENCY_AND_BACKUP_PUT);
        expect(res.status, await res.clone().text()).toBe(200);
        await activityChecksSettled();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(order).toEqual(['rescale', 'live check']);
      const saved = await savedProviderSettings(ctx.user.id);
      expect(
        (saved.backupConfig as { providers?: Record<string, unknown> } | null)?.providers?.[
          PHOTO_PROVIDER
        ]
      ).toBeUndefined();
      expect((await savedSettings(ctx.user.id)).currencyUnit).toBe('JPY');
    });

    test('a storage provider deleted during the rescale passes the ownership check taken before it and is dropped by the live check', async () => {
      await seedStorageDestinations(ctx.user.id);
      await setCurrency(ctx.user.id, 'USD');
      await activityChecksSettled();
      const rescale = currencyRescale.rescaleOwnedMoney;
      let deletedDuringRescale = false;
      const spy = spyOn(currencyRescale, 'rescaleOwnedMoney').mockImplementation(
        async (...args) => {
          await deletePhotoProvider();
          deletedDuringRescale = true;
          await rescale(...args);
        }
      );
      try {
        const res = await ctx.authed('PUT', '/api/v1/settings', CURRENCY_AND_BACKUP_PUT);
        expect(res.status, await res.clone().text()).toBe(200);
        await activityChecksSettled();
      } finally {
        spy.mockRestore();
      }
      expect(deletedDuringRescale).toBe(true);
      const saved = await savedProviderSettings(ctx.user.id);
      expect(
        (saved.backupConfig as { providers?: Record<string, unknown> } | null)?.providers?.[
          PHOTO_PROVIDER
        ]
      ).toBeUndefined();
      expect((await savedSettings(ctx.user.id)).currencyUnit).toBe('JPY');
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
      const settings = (await json<{ data: Settings }>(read)).data;
      expect(settings.currencyUnit).toBe('JPY');
      expect(settings.unitPreferences).toMatchObject({
        distanceUnit: 'kilometers',
        volumeUnit: 'liters',
      });
    });
  }
);
