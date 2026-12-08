import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { backupService } from '../../sync/backup';
import { restoreService } from '../../sync/restore';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Cadence {
  intervalMin: number;
  distanceM: number;
  wakeLock: boolean;
}

async function cadence(body?: object): Promise<Cadence> {
  const res = await (body
    ? ctx.authed('PUT', '/api/v1/settings', { checkinSettings: body })
    : ctx.authed('GET', '/api/v1/settings'));
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json<DataEnvelope<{ checkinSettings: Cadence }>>(res)).data.checkinSettings;
}

const put = (body: unknown) => ctx.authed('PUT', '/api/v1/settings', { checkinSettings: body });

describe('auto check-in settings', () => {
  test('default to every 5 minutes or 1 km, with the screen allowed to sleep', async () => {
    expect(await cadence()).toEqual({ intervalMin: 5, distanceM: 1000, wakeLock: false });
  });

  test('a change to one field keeps the others', async () => {
    expect(await cadence({ intervalMin: 10 })).toEqual({
      intervalMin: 10,
      distanceM: 1000,
      wakeLock: false,
    });
    expect(await cadence({ wakeLock: true })).toEqual({
      intervalMin: 10,
      distanceM: 1000,
      wakeLock: true,
    });
    expect(await cadence()).toMatchObject({ intervalMin: 10, wakeLock: true });
  });

  test.each([
    [{ intervalMin: 0 }],
    [{ intervalMin: 61 }],
    [{ intervalMin: 2.5 }],
    [{ distanceM: 99 }],
    [{ distanceM: 10_001 }],
    [{ wakeLock: 'yes' }],
    [{ everySecond: true }],
    [null],
  ])('refuses %j', async (body) => {
    expect((await put(body)).status).toBe(400);
    expect(await cadence()).toEqual({ intervalMin: 5, distanceM: 1000, wakeLock: false });
  });

  test('a restore keeps the account’s own settings, not the backup’s', async () => {
    await cadence({ intervalMin: 15, distanceM: 2000 });
    const zip = await backupService.exportAsZip(ctx.user.id);
    await cadence({ intervalMin: 2, distanceM: 500, wakeLock: true });
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await cadence()).toEqual({ intervalMin: 2, distanceM: 500, wakeLock: true });
  });
});
