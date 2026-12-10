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

async function createS3Provider(displayName: string): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/providers', {
    domain: 'storage',
    providerType: 's3',
    displayName,
    credentials: { accessKeyId: 'k', secretAccessKey: 'secret' },
    config: { endpoint: 'https://s3.example.com', bucket: 'b', region: 'us-east-1' },
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

function defaults(over: Record<string, string | null> = {}) {
  return {
    vehicle_photos: null,
    expense_receipts: null,
    insurance_docs: null,
    odometer_readings: null,
    ...over,
  };
}

function categoryMap() {
  const base = { enabled: true, folderPath: '/Backups' };
  return {
    vehicle_photos: { ...base },
    expense_receipts: { ...base },
    insurance_docs: { ...base },
    odometer_readings: { ...base },
  };
}

interface SettingsBody {
  data: {
    storageConfig: {
      defaults: Record<string, string | null>;
      providerCategories: Record<string, unknown>;
    };
    backupConfig: { providers: Record<string, unknown> };
  };
}

async function getSettings(): Promise<SettingsBody['data']> {
  const res = await ctx.authed('GET', '/api/v1/settings');
  expect(res.status).toBe(200);
  return (await json<SettingsBody>(res)).data;
}

describe('DELETE /providers/:id scrubs the provider from storage + backup config', () => {
  test('deleting a storage provider nulls its storageConfig default + removes its categories & backup entry', async () => {
    const id = await createS3Provider('Drive To Delete');

    const put = await ctx.authed('PUT', '/api/v1/settings', {
      storageConfig: {
        defaults: defaults({ vehicle_photos: id }),
        providerCategories: { [id]: categoryMap() },
      },
      backupConfig: {
        providers: { [id]: { enabled: true, folderPath: '/Backups', retentionCount: 7 } },
      },
    });
    expect(put.status, await put.text()).toBe(200);

    const before = await getSettings();
    expect(before.storageConfig.defaults.vehicle_photos).toBe(id);
    expect(before.storageConfig.providerCategories[id]).toBeDefined();
    expect(before.backupConfig.providers[id]).toBeDefined();

    const del = await ctx.authed('DELETE', `/api/v1/providers/${id}`);
    expect(del.status).toBe(204);

    const after = await getSettings();
    expect(after.storageConfig.defaults.vehicle_photos, 'default nulled').toBeNull();
    expect(after.storageConfig.providerCategories[id], 'category entry removed').toBeUndefined();
    expect(after.backupConfig.providers[id], 'backup entry removed').toBeUndefined();
  });

  test('deleting a storage provider leaves OTHER providers’ config references intact', async () => {
    const keep = await createS3Provider('Keep');
    const drop = await createS3Provider('Drop');

    await ctx.authed('PUT', '/api/v1/settings', {
      storageConfig: {
        defaults: defaults({ vehicle_photos: keep, expense_receipts: drop }),
        providerCategories: { [keep]: categoryMap(), [drop]: categoryMap() },
      },
    });

    const del = await ctx.authed('DELETE', `/api/v1/providers/${drop}`);
    expect(del.status).toBe(204);

    const after = await getSettings();
    expect(after.storageConfig.defaults.vehicle_photos).toBe(keep);
    expect(after.storageConfig.defaults.expense_receipts, 'falls back to Keep').toBe(keep);
    expect(after.storageConfig.providerCategories[keep]).toBeDefined();
    expect(after.storageConfig.providerCategories[drop]).toBeUndefined();
  });

  test('a deleted default falls back to null when no other storage has that category on', async () => {
    const keep = await createS3Provider('Keep');
    const drop = await createS3Provider('Drop');
    const receiptsOff = { ...categoryMap(), expense_receipts: { enabled: false, folderPath: 'r' } };

    await ctx.authed('PUT', '/api/v1/settings', {
      storageConfig: {
        defaults: defaults({ vehicle_photos: drop, expense_receipts: drop }),
        providerCategories: { [keep]: receiptsOff, [drop]: categoryMap() },
      },
    });

    const del = await ctx.authed('DELETE', `/api/v1/providers/${drop}`);
    expect(del.status).toBe(204);

    const after = await getSettings();
    expect(after.storageConfig.defaults.vehicle_photos).toBe(keep);
    expect(after.storageConfig.defaults.expense_receipts).toBeNull();
  });

  test('a deleted default skips a disabled storage and moves to an active one', async () => {
    const off = await createS3Provider('Off');
    const on = await createS3Provider('On');
    const drop = await createS3Provider('Drop');
    await ctx.sql.run("UPDATE user_providers SET status = 'disabled' WHERE id = ?", [off]);

    await ctx.authed('PUT', '/api/v1/settings', {
      storageConfig: {
        defaults: defaults({ vehicle_photos: drop }),
        providerCategories: { [off]: categoryMap(), [on]: categoryMap(), [drop]: categoryMap() },
      },
    });

    const del = await ctx.authed('DELETE', `/api/v1/providers/${drop}`);
    expect(del.status).toBe(204);

    const after = await getSettings();
    expect(after.storageConfig.defaults.vehicle_photos).toBe(on);
  });

  test('a deleted default falls back to null when the only other storage is disabled', async () => {
    const off = await createS3Provider('Off');
    const drop = await createS3Provider('Drop');
    await ctx.sql.run("UPDATE user_providers SET status = 'disabled' WHERE id = ?", [off]);

    await ctx.authed('PUT', '/api/v1/settings', {
      storageConfig: {
        defaults: defaults({ vehicle_photos: drop }),
        providerCategories: { [off]: categoryMap(), [drop]: categoryMap() },
      },
    });

    const del = await ctx.authed('DELETE', `/api/v1/providers/${drop}`);
    expect(del.status).toBe(204);

    const after = await getSettings();
    expect(after.storageConfig.defaults.vehicle_photos).toBeNull();
  });
});

describe('POST /providers makes the first storage the default photo source', () => {
  test('the first storage becomes the default for every photo category', async () => {
    const first = await createS3Provider('First');

    const { storageConfig } = await getSettings();
    expect(storageConfig.defaults).toEqual(
      defaults({
        vehicle_photos: first,
        expense_receipts: first,
        insurance_docs: first,
        odometer_readings: first,
      })
    );
  });

  test('a later storage fills only categories that have no default', async () => {
    const first = await createS3Provider('First');
    await ctx.authed('PUT', '/api/v1/settings', {
      storageConfig: { defaults: { insurance_docs: null }, providerCategories: {} },
    });

    const second = await createS3Provider('Second');

    const { storageConfig } = await getSettings();
    expect(storageConfig.defaults.expense_receipts).toBe(first);
    expect(storageConfig.defaults.insurance_docs).toBe(second);
  });
});
