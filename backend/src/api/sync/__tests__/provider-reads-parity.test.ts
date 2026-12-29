import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { errorHandler, optionalAuth } from '../../../middleware';
import { routeGuard } from '../../../permissions/route-guard';
import {
  createTestApp,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { traceRequest } from '../../../test-helpers/query-trace';
import { sweepConfig } from '../../../test-helpers/route-sweep';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import {
  DEV_REFERENCE_SHA,
  devProviderRoutes,
  devSyncRoutes,
} from './reference/dev-provider-reads';

const referenceApp = new Hono();
referenceApp.onError(errorHandler);
referenceApp.use('/api/*', optionalAuth);
referenceApp.use('/api/*', routeGuard);
referenceApp.route('/api/v1/sync', devSyncRoutes);
referenceApp.route('/api/v1/providers', devProviderRoutes);

const P = {
  zip: 'prp-zip',
  both: 'prp-both',
  sheets: 'prp-sheets',
  off: 'prp-off',
  photos: 'prp-photos',
  unreadable: 'prp-unreadable',
  gone: 'prp-gone',
  missing: 'prp-missing',
  foreign: 'prp-foreign',
} as const;

const ZIP = { enabled: true, folderPath: 'VROOM', retentionCount: 5 };
const LAST_BACKUP_AT = '2024-06-01T00:00:00.000Z';

const BACKUPS = '/api/v1/sync/backups/providers';
const RESTORE = '/api/v1/sync/restore/providers';
const syncStatus = (id: string) => `/api/v1/providers/${id}/sync-status`;

const LIST_PATHS = [BACKUPS, RESTORE];
const PROVIDER_PATHS = [
  `${BACKUPS}?providerId=${P.zip}`,
  `${BACKUPS}?providerId=${P.both}`,
  `${BACKUPS}?providerId=${P.off}`,
  `${BACKUPS}?providerId=${P.missing}`,
  `${BACKUPS}?providerId=${P.foreign}`,
  syncStatus(P.zip),
  syncStatus(P.both),
  syncStatus(P.off),
  syncStatus(P.missing),
  syncStatus(P.foreign),
];
const ALL_PATHS = [...LIST_PATHS, ...PROVIDER_PATHS];

let ctx: TestApp;
let other: Invitee;
let denied: Invitee;

interface Answer {
  status: number;
  type: string | null;
  body: string;
}

const headers = (cookie?: string): Record<string, string> => ({
  'Sec-Fetch-Site': 'same-origin',
  ...(cookie && { Cookie: cookie }),
});

async function answer(app: Hono, path: string, cookie?: string): Promise<Answer> {
  const res = await app.request(path, { headers: headers(cookie) });
  return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
}

function byProviderId(answered: Answer): unknown {
  const parsed = JSON.parse(answered.body) as { data?: unknown };
  if (answered.status !== 200 || !Array.isArray(parsed.data)) return parsed;
  const rows = [...(parsed.data as { providerId: string }[])];
  rows.sort((a, b) => a.providerId.localeCompare(b.providerId));
  return { ...parsed, data: rows };
}

async function insertProvider(
  id: string,
  userId: string,
  providerType: string,
  options: { status?: string; config?: object; credentials?: string } = {}
): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
     VALUES (?, ?, 'storage', ?, ?, ?, ?, ?)`,
    [
      id,
      userId,
      providerType,
      `Name ${id}`,
      options.credentials ?? '',
      JSON.stringify(options.config ?? {}),
      options.status ?? 'active',
    ]
  );
}

async function setBackupConfig(userId: string, providers: Record<string, object>): Promise<void> {
  await ctx.sql.run(
    'INSERT INTO user_preferences (user_id, backup_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET backup_config = excluded.backup_config',
    [userId, JSON.stringify({ providers })]
  );
}

async function uploadFake(
  providerId: string,
  userId: string,
  fileName: string,
  folder = 'VROOM'
): Promise<void> {
  const provider = await getStorageProviderRegistry().getProvider(providerId, userId);
  await provider.upload({
    buffer: Buffer.from(fileName),
    fileName,
    mimeType: 'application/zip',
    entityType: 'backup',
    entityId: 'backup',
    pathHint: folder,
    rawPath: folder,
  });
}

async function seedPhotos(): Promise<void> {
  const photoRows: [string, string, string][] = [
    ['prp-ph-1', ctx.user.id, 'vehicle'],
    ['prp-ph-2', ctx.user.id, 'vehicle'],
    ['prp-ph-3', ctx.user.id, 'expense'],
    ['prp-ph-4', ctx.user.id, 'insurance_policy'],
    ['prp-ph-5', ctx.user.id, 'odometer_entry'],
    ['prp-ph-6', other.id, 'vehicle'],
  ];
  for (const [id, userId, entityType] of photoRows) {
    await ctx.sql.run(
      `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
       VALUES (?, ?, ?, 'e', 'f.jpg', 'image/jpeg', 1)`,
      [id, userId, entityType]
    );
  }
  const refRows: [string, string, string][] = [
    ['prp-ph-1', P.zip, 'active'],
    ['prp-ph-2', P.zip, 'failed'],
    ['prp-ph-3', P.zip, 'pending'],
    ['prp-ph-4', P.zip, 'active'],
    ['prp-ph-5', P.zip, 'failed'],
    ['prp-ph-6', P.zip, 'active'],
    ['prp-ph-1', P.off, 'failed'],
    ['prp-ph-3', P.off, 'active'],
    ['prp-ph-2', P.foreign, 'active'],
  ];
  for (const [photoId, providerId, status] of refRows) {
    await ctx.sql.run(
      `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
       VALUES (?, ?, ?, '', ?)`,
      [`ref-${photoId}-${providerId}`, photoId, providerId, status]
    );
  }
}

async function denyOnServer(userId: string, permission: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, 'server', NULL, ?, 'deny')",
    [`po-${userId}-${permission}`, userId, permission]
  );
}

beforeAll(async () => {
  sweepConfig(true);
  ctx = await createTestApp();
  other = await createInvitee(ctx, 'prp-other');
  denied = await createInvitee(ctx, 'prp-denied');
  await insertProvider(P.zip, ctx.user.id, 'fake', {
    config: { accountEmail: 'zip@example.com' },
  });
  await insertProvider(P.both, ctx.user.id, 'fake', { config: { providerRootPath: 'Root' } });
  await insertProvider(P.sheets, ctx.user.id, 'fake');
  await insertProvider(P.off, ctx.user.id, 'fake', { status: 'disabled' });
  await insertProvider(P.photos, ctx.user.id, 'google-photos');
  await insertProvider(P.unreadable, ctx.user.id, 's3', {
    credentials: 'not-a-sealed-secret',
    config: { endpoint: 'https://s3.example.com', bucket: 'b', region: 'r' },
  });
  await insertProvider(P.foreign, other.id, 'fake');
  await setBackupConfig(ctx.user.id, {
    [P.zip]: { ...ZIP, lastBackupAt: LAST_BACKUP_AT },
    [P.both]: {
      ...ZIP,
      folderPath: 'Both',
      lastBackupAt: LAST_BACKUP_AT,
      sheetsSyncEnabled: true,
      sheetsSpreadsheetId: 'sheet-1',
    },
    [P.sheets]: { ...ZIP, enabled: false, sheetsSyncEnabled: true, sheetsSpreadsheetId: 'sheet-2' },
    [P.off]: { ...ZIP, lastBackupAt: LAST_BACKUP_AT },
    [P.photos]: { ...ZIP, lastBackupAt: LAST_BACKUP_AT },
    [P.unreadable]: { ...ZIP, lastBackupAt: LAST_BACKUP_AT },
    [P.gone]: { ...ZIP, lastBackupAt: LAST_BACKUP_AT },
  });
  await setBackupConfig(other.id, { [P.foreign]: { ...ZIP, lastBackupAt: LAST_BACKUP_AT } });
  await uploadFake(P.zip, ctx.user.id, 'vroom-backup-a.zip');
  await uploadFake(P.zip, ctx.user.id, 'vroom-backup-b.zip');
  await uploadFake(P.zip, ctx.user.id, 'notes.txt');
  await uploadFake(P.off, ctx.user.id, 'vroom-backup-off.zip');
  await uploadFake(P.both, ctx.user.id, 'vroom-backup-root.zip', 'Root/Both');
  await uploadFake(P.both, ctx.user.id, 'vroom-backup-elsewhere.zip', 'Both');
  await uploadFake(P.foreign, other.id, 'vroom-backup-foreign.zip');
  await seedPhotos();
  for (const permission of [
    'account.backup.run',
    'account.backup.restore',
    'account.provider.manage',
  ]) {
    await denyOnServer(denied.id, permission);
  }
}, SETUP_TIMEOUT_MS);

afterAll(() => {
  sweepConfig(false);
  ctx.close();
});

const UNORDERED_LISTS = new Set([BACKUPS, RESTORE]);

function comparable(path: string, answered: Answer): unknown {
  if (answered.status !== 200 || !UNORDERED_LISTS.has(path)) return answered;
  return { ...answered, body: byProviderId(answered) };
}

async function expectParity(path: string, cookie?: string): Promise<Answer> {
  const expected = await answer(referenceApp, path, cookie);
  const actual = await answer(ctx.app, path, cookie);
  expect({ path, ...(comparable(path, actual) as object) }).toEqual({
    path,
    ...(comparable(path, expected) as object),
  });
  return actual;
}

describe(`provider reads answer as dev ${DEV_REFERENCE_SHA.slice(0, 8)} did`, () => {
  test('the owner gets the same lists, compared by provider id', async () => {
    const backups = await expectParity(BACKUPS, ctx.cookie);
    const listed = (JSON.parse(backups.body) as { data: { providerId: string }[] }).data;
    expect(listed.map((row) => row.providerId).sort()).toEqual(
      [P.both, P.gone, P.off, P.unreadable, P.zip].sort()
    );
    const restore = await expectParity(RESTORE, ctx.cookie);
    const offered = (JSON.parse(restore.body) as { data: { providerId: string }[] }).data;
    expect(offered.map((row) => row.providerId).sort()).toEqual(
      [P.both, P.sheets, P.unreadable, P.zip].sort()
    );
  });

  test('the owner gets the same answer for each own, disabled, missing and foreign provider', async () => {
    const statuses: number[] = [];
    for (const path of PROVIDER_PATHS) statuses.push((await expectParity(path, ctx.cookie)).status);
    expect(statuses).toEqual([200, 200, 200, 404, 404, 200, 200, 200, 404, 404]);
  });

  test('the counted sync status matches dev byte for byte', async () => {
    const actual = await answer(ctx.app, syncStatus(P.zip), ctx.cookie);
    expect(actual).toEqual(await answer(referenceApp, syncStatus(P.zip), ctx.cookie));
    expect(JSON.parse(actual.body).data).toEqual({
      vehicle_photos: { total: 2, synced: 2, failed: 1 },
      expense_receipts: { total: 1, synced: 0, failed: 0 },
      insurance_docs: { total: 1, synced: 1, failed: 0 },
      odometer_readings: { total: 1, synced: 0, failed: 1 },
    });
  });

  test('another account sees only its own providers and gets the same 404 for the owner’s', async () => {
    const statuses: number[] = [];
    for (const path of ALL_PATHS) statuses.push((await expectParity(path, other.cookie)).status);
    expect(statuses).toEqual([200, 200, 404, 404, 404, 404, 200, 404, 404, 404, 404, 200]);
  });

  test('a caller denied the permission gets the same refusal', async () => {
    for (const path of ALL_PATHS) {
      expect((await expectParity(path, denied.cookie)).status).toBe(403);
    }
  });

  test('a signed-out caller gets the same refusal', async () => {
    for (const path of ALL_PATHS) {
      expect((await expectParity(path)).status).toBe(401);
    }
  });

  test('an account without a preferences row answers as dev and still gets its row', async () => {
    const fresh = await createInvitee(ctx, 'prp-fresh');
    await insertProvider('prp-fresh-zip', fresh.id, 'fake');
    const paths = [BACKUPS, RESTORE, `${BACKUPS}?providerId=prp-fresh-zip`];
    for (const path of paths) {
      await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [fresh.id]);
      const expected = await answer(referenceApp, path, fresh.cookie);
      await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [fresh.id]);
      const actual = await answer(ctx.app, path, fresh.cookie);
      expect({ path, ...actual }).toEqual({ path, ...expected });
      const rows = await ctx.sql.all('SELECT user_id FROM user_preferences WHERE user_id = ?', [
        fresh.id,
      ]);
      expect(rows).toHaveLength(1);
    }
  });
});

function isPreferencesRead(text: string): boolean {
  return text.startsWith('select "user_id", "unit_preferences"');
}

async function traceBoth(path: string, cookie?: string) {
  const dev = await traceRequest(async () =>
    referenceApp.request(path, { headers: headers(cookie) })
  );
  const now = await traceRequest(async () => ctx.app.request(path, { headers: headers(cookie) }));
  return { dev, now };
}

describe('provider reads take no more round trips than dev', () => {
  const MEASURED: Record<string, { dev: number; now: number }> = {
    [BACKUPS]: { dev: 14, now: 10 },
    [RESTORE]: { dev: 4, now: 4 },
    [`${BACKUPS}?providerId=${P.zip}`]: { dev: 4, now: 3 },
    [syncStatus(P.zip)]: { dev: 4, now: 3 },
  };

  for (const [path, counts] of Object.entries(MEASURED)) {
    test(`${path} takes ${counts.now} where dev took ${counts.dev}`, async () => {
      const { cookie } = await requestAs(ctx, ctx.user.id);
      const { dev, now } = await traceBoth(path, cookie);
      expect(now.status).toBe(200);
      expect({ dev: dev.roundTrips, now: now.roundTrips }).toEqual(counts);
      expect(now.detached).toBe(dev.detached);
    });
  }
});

describe('provider reads keep dev’s checks, statement for statement and in order', () => {
  test('the backup lists drop only the preferences rereads', async () => {
    const { cookie } = await requestAs(ctx, ctx.user.id);
    for (const path of [
      BACKUPS,
      `${BACKUPS}?providerId=${P.zip}`,
      `${BACKUPS}?providerId=${P.both}`,
    ]) {
      const { dev, now } = await traceBoth(path, cookie);
      expect(dev.sql.filter(isPreferencesRead).length).toBeGreaterThan(0);
      expect({ path, sql: now.sql }).toEqual({
        path,
        sql: dev.sql.filter((text) => !isPreferencesRead(text)),
      });
    }
  });

  test('the restore list runs dev’s statements unchanged', async () => {
    const { cookie } = await requestAs(ctx, ctx.user.id);
    const { dev, now } = await traceBoth(RESTORE, cookie);
    expect(now.sql).toEqual(dev.sql);
    expect(now.sql.at(-2)).toContain('"status" <> ');
    expect(isPreferencesRead(now.sql.at(-1) ?? '')).toBe(true);
  });

  test('sync status keeps the ownership check first and merges only the two counts after it', async () => {
    const { cookie } = await requestAs(ctx, ctx.user.id);
    const { dev, now } = await traceBoth(syncStatus(P.zip), cookie);
    expect(now.sql.slice(0, -1)).toEqual(dev.sql.slice(0, -2));
    expect(dev.sql.at(-3)).toContain('from "user_providers"');
    const merged = now.sql.at(-1) ?? '';
    expect(merged).toContain('from "photos"');
    expect(merged).toContain('from "photo_refs"');
    expect(merged).not.toContain('user_providers');
  });

  test('every refusal and missing provider runs exactly dev’s statements', async () => {
    const refusals: [string, string | undefined][] = [
      ...ALL_PATHS.map((path): [string, string | undefined] => [path, undefined]),
      ...ALL_PATHS.map((path): [string, string | undefined] => [path, denied.cookie]),
      ...PROVIDER_PATHS.filter((path) => !path.includes(P.foreign)).map(
        (path): [string, string | undefined] => [path, other.cookie]
      ),
      [`${BACKUPS}?providerId=${P.missing}`, ctx.cookie],
      [`${BACKUPS}?providerId=${P.foreign}`, ctx.cookie],
      [syncStatus(P.missing), ctx.cookie],
      [syncStatus(P.foreign), ctx.cookie],
    ];
    for (const [path, cookie] of refusals) {
      const { dev, now } = await traceBoth(path, cookie);
      expect(now.status).toBeGreaterThanOrEqual(400);
      expect({ path, status: now.status, sql: now.sql }).toEqual({
        path,
        status: dev.status,
        sql: dev.sql,
      });
    }
  });
});

describe('a provider disconnected while it opens', () => {
  async function answerWithDisconnect(app: Hono, path: string, owner: Invitee, id: string) {
    await insertProvider(id, owner.id, 'fake');
    await uploadFake(id, owner.id, 'vroom-backup-race.zip');
    const registry = getStorageProviderRegistry();
    const open = registry.getProvider.bind(registry);
    const listed: string[] = [];
    const opening = spyOn(registry, 'getProvider').mockImplementation(
      async (providerId, userId, loaded) => {
        const provider = await open(providerId, userId, loaded);
        if (providerId !== id) return provider;
        await ctx.sql.run('DELETE FROM user_providers WHERE id = ?', [id]);
        const list = provider.list.bind(provider);
        provider.list = (folder) => {
          listed.push(folder);
          return list(folder);
        };
        return provider;
      }
    );
    try {
      return { answered: await answer(app, path, owner.cookie), listed };
    } finally {
      opening.mockRestore();
    }
  }

  test('lists nothing from it, as dev did, on both backup list routes', async () => {
    const owner = await createInvitee(ctx, 'prp-race');
    const id = 'prp-race-zip';
    await setBackupConfig(owner.id, { [id]: { ...ZIP, lastBackupAt: LAST_BACKUP_AT } });
    for (const path of [`${BACKUPS}?providerId=${id}`, BACKUPS]) {
      const dev = await answerWithDisconnect(referenceApp, path, owner, id);
      const now = await answerWithDisconnect(ctx.app, path, owner, id);
      expect({ path, ...now }).toEqual({ path, ...dev });
      expect(now.listed).toEqual([]);
      expect(now.answered.status).toBe(200);
    }
  });
});
