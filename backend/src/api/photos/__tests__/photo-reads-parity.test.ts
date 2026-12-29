import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { photoRefs, userProviders } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import {
  type Members,
  overrideOn,
  seedCar,
  seedMembers,
  shareCar,
} from '../../../test-helpers/members';
import { type QueryTrace, traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { PhotoRefRepository } from '../photo-ref-repository';
import {
  getPhotoServeMetadataForEntity,
  getPhotoThumbnailForEntity,
  listPhotosForEntity,
  readPhotoBytes,
} from '../photo-service';
import {
  FAKE_PROVIDER_ID,
  type FakePhotoStorage,
  installFakePhotoStorage,
} from './fake-photo-storage';
import {
  DEV_REFERENCE_SHA,
  listPhotosForEntity as devListPhotosForEntity,
  devReadPhotoBytes,
  requireEntityPhoto as devRequireEntityPhoto,
  referenceApp,
} from './reference/dev-photo-reads';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const BASE = 1_706_000_000;
const CAR = 'ppr-car';
const OTHER_CAR = 'ppr-other-car';
const BACKUP = 'ppr-prov-backup';
const OLD = 'ppr-prov-old';
const SERVED_HEADERS = [
  'content-type',
  'content-length',
  'cache-control',
  'etag',
  'x-content-type-options',
  'cross-origin-resource-policy',
];

type App = { request: TestApp['app']['request'] };

interface Caller {
  name: string;
  cookie: string;
}

let ctx: TestApp;
let storage: FakePhotoStorage;
let m: Members;
let blind: Caller;
let callers: Caller[];
let entities: Record<string, string>;
let devApp: App;

async function provider(id: string, ownerId: string, status = 'active'): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES (?, ?, 'storage', 'fake', ?, 'unused', ?)`,
    [id, ownerId, id, status]
  );
}

async function photo(
  id: string,
  entityType: string,
  entityId: string,
  sortOrder: number,
  userId = ctx.user.id
): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size, sort_order, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'image/jpeg', ?, ?, NULL, ?)`,
    [id, userId, entityType, entityId, `${id}.jpg`, 100 + sortOrder, sortOrder, BASE + sortOrder]
  );
}

async function ref(
  photoId: string,
  providerId: string,
  syncedAt: number | null,
  status = 'active',
  id = `${photoId}-${providerId}`
): Promise<void> {
  const stored = await storage.provider.upload({
    buffer: Buffer.from(`${photoId} on ${providerId}`),
    fileName: `${photoId}.jpg`,
    mimeType: 'image/jpeg',
    entityType: 'vehicle',
    entityId: CAR,
    pathHint: '',
  });
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status, synced_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, photoId, providerId, stored.externalId, status, syncedAt, BASE]
  );
}

async function seedEntities(): Promise<Record<string, string>> {
  await ctx.sql.run(
    "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('ppr-exp', ?, ?, 'fuel', ?, 100)",
    [CAR, ctx.user.id, BASE]
  );
  await ctx.sql.run(
    "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('ppr-fin', ?, ?, 'financial', ?, 100)",
    [CAR, ctx.user.id, BASE]
  );
  await ctx.sql.run(
    'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES (?, ?, ?, 10, ?)',
    ['ppr-odo', CAR, ctx.user.id, BASE]
  );
  await ctx.sql.run(
    "INSERT INTO insurance_policies (id, user_id, company) VALUES ('ppr-pol', ?, 'Mutual')",
    [ctx.user.id]
  );
  await ctx.sql.run(
    "INSERT INTO insurance_claims (id, policy_id, vehicle_id, claim_date, claim_type) VALUES ('ppr-claim', 'ppr-pol', ?, ?, 'collision')",
    [CAR, BASE]
  );
  return {
    vehicle: CAR,
    expense: 'ppr-exp',
    financial: 'ppr-fin',
    odometer_entry: 'ppr-odo',
    insurance_policy: 'ppr-pol',
    insurance_claim: 'ppr-claim',
  };
}

const entityTypeOf = (key: string) => (key === 'financial' ? 'expense' : key);

async function seed(): Promise<void> {
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'ppr');
  await seedCar(ctx, OTHER_CAR, m.stranger.id);
  const blindMember = await createInvitee(ctx, 'ppr-blind');
  await shareCar(ctx, CAR, blindMember, 'viewer');
  await overrideOn(ctx, CAR, blindMember, 'vehicle.read', 'deny');
  blind = { name: 'blind', cookie: blindMember.cookie };
  storage = await installFakePhotoStorage(ctx);
  await provider(BACKUP, ctx.user.id);
  await provider(OLD, ctx.user.id);
  entities = await seedEntities();
  for (const [key, entityId] of Object.entries(entities)) {
    const entityType = entityTypeOf(key);
    await photo(`${key}-a`, entityType, entityId, 1);
    await photo(`${key}-b`, entityType, entityId, 0);
    await ref(`${key}-a`, FAKE_PROVIDER_ID, BASE);
    await ref(`${key}-a`, BACKUP, BASE + 50);
    await ref(`${key}-b`, BACKUP, BASE + 10);
  }
  await photo('ppr-fallback', 'vehicle', CAR, 2);
  await ref('ppr-fallback', BACKUP, BASE + 100);
  await ref('ppr-fallback', OLD, BASE + 200);
  await ref('ppr-fallback', FAKE_PROVIDER_ID, BASE + 300, 'pending');
  await photo('ppr-null-sync', 'vehicle', CAR, 3);
  await ref('ppr-null-sync', BACKUP, null);
  await ref('ppr-null-sync', OLD, BASE + 50);
  await photo('ppr-no-ref', 'vehicle', CAR, 4);
  await ref('ppr-no-ref', FAKE_PROVIDER_ID, null, 'failed');
  await photo('ppr-editor-own', 'vehicle', CAR, 5, m.editor.id);
  await provider('ppr-prov-editor', m.editor.id);
  await ref('ppr-editor-own', 'ppr-prov-editor', BASE);
  await photo('ppr-stranger-photo', 'vehicle', OTHER_CAR, 0, m.stranger.id);
  callers = [
    { name: 'owner', cookie: ctx.cookie },
    { name: 'viewer', cookie: m.viewer.cookie },
    { name: 'editor', cookie: m.editor.cookie },
    { name: 'coOwner', cookie: m.coOwner.cookie },
    { name: 'stranger', cookie: m.stranger.cookie },
    { name: 'disabled', cookie: m.disabled.cookie },
    blind,
  ];
}

async function answer(app: App, cookie: string, url: string, ifNoneMatch?: string) {
  const res = await app.request(url, {
    headers: { cookie, ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}) },
  });
  const headers = Object.fromEntries(SERVED_HEADERS.map((name) => [name, res.headers.get(name)]));
  const body = Buffer.from(await res.arrayBuffer()).toString('base64');
  return { status: res.status, headers, body };
}

async function expectParity(url: string, who: Caller[] = callers, ifNoneMatch?: string) {
  const seen: Record<string, number> = {};
  for (const caller of who) {
    const expected = await answer(devApp, caller.cookie, url, ifNoneMatch);
    const actual = await answer(ctx.app, caller.cookie, url, ifNoneMatch);
    expect({ who: caller.name, url, ...actual }).toEqual({ who: caller.name, url, ...expected });
    seen[caller.name] = actual.status;
  }
  return seen;
}

interface ListBody {
  data: { id: string }[];
}

const decoded = (base64: string): unknown => JSON.parse(Buffer.from(base64, 'base64').toString());

function byIdBody(base64: string): unknown {
  const body = decoded(base64) as ListBody;
  if (!Array.isArray(body.data)) return body;
  return { ...body, data: [...body.data].sort((a, b) => a.id.localeCompare(b.id)) };
}

const idsOf = (base64: string) => (decoded(base64) as ListBody).data.map((row) => row.id);

async function listedIds(cookie: string, url: string): Promise<string[]> {
  const res = await ctx.app.request(url, { headers: { cookie } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { id: string }[] }).data.map((row) => row.id);
}

async function roundTrips(cookie: string, url: string) {
  const count = async (app: App) => {
    await (await app.request('/api/v1/auth/me', { headers: { cookie } })).arrayBuffer();
    const trace = await traceRequest(async () => app.request(url, { headers: { cookie } }));
    expect(trace.status).toBe(200);
    return trace.roundTrips;
  };
  return { dev: await count(devApp), now: await count(ctx.app) };
}

const listUrl = (entityType: string, entityId: string, query = '') =>
  `/api/v1/photos/${entityType}/${entityId}${query}`;
const thumbUrl = (entityType: string, entityId: string, photoId: string) =>
  `/api/v1/photos/${entityType}/${entityId}/${photoId}/thumbnail`;
const carThumbUrl = (vehicleId: string, photoId: string) =>
  `/api/v1/vehicles/${vehicleId}/photos/${photoId}/thumbnail`;

const SCENARIO_COUNTS = [
  { name: 'owned car with two or more photos', url: listUrl('vehicle', CAR), dev: 6, now: 5 },
  { name: 'owner, default provider', url: thumbUrl('vehicle', CAR, 'vehicle-a'), dev: 12, now: 10 },
  {
    name: 'viewer, default provider',
    url: thumbUrl('vehicle', CAR, 'vehicle-a'),
    dev: 12,
    now: 10,
  },
  { name: 'owner, default provider', url: carThumbUrl(CAR, 'vehicle-a'), dev: 11, now: 9 },
  { name: 'viewer, default provider', url: carThumbUrl(CAR, 'vehicle-a'), dev: 11, now: 9 },
];

const SERVING_DATA = /\b(?:from|join)\s+"?(?:photos|photo_refs|user_providers)\b/i;

const DATA_READ = /\b(?:from|join)\s+"?(?:photos|photo_refs|user_providers|user_preferences)\b/i;

function accessShape(statements: string[]): string[] {
  const shape: string[] = [];
  for (const text of statements) {
    const entry = DATA_READ.test(text) ? 'data read' : text;
    if (entry === 'data read' && shape.at(-1) === entry) continue;
    shape.push(entry);
  }
  return shape;
}

const ALLOWED = { owner: 200, viewer: 200, editor: 200, coOwner: 200 };

beforeEach(async () => {
  setSystemTime(NOW);
  ctx = await createTestApp();
  devApp = referenceApp(ctx.app);
  await seed();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  storage.restore();
  ctx.close();
  setSystemTime();
});

describe('photo reads match dev', () => {
  test('the reference is pinned to a dev commit', () => {
    expect(DEV_REFERENCE_SHA).toMatch(/^[0-9a-f]{40}$/);
  });

  test('GET /photos/:entityType/:entityId lists the same photos for every caller', async () => {
    for (const [key, entityId] of Object.entries(entities)) {
      const seen = await expectParity(listUrl(entityTypeOf(key), entityId));
      expect(seen['stranger']).toBe(404);
      expect(seen['disabled']).toBe(401);
    }
    expect(await listedIds(ctx.cookie, listUrl('vehicle', CAR))).toEqual([
      'vehicle-b',
      'vehicle-a',
      'ppr-fallback',
      'ppr-null-sync',
      'ppr-no-ref',
    ]);
    expect(await listedIds(m.editor.cookie, listUrl('vehicle', CAR))).toContain('ppr-editor-own');
    const vehicleSeen = await expectParity(listUrl('vehicle', CAR));
    expect(vehicleSeen).toMatchObject({ ...ALLOWED, blind: 403 });
  });

  test('GET /photos/:entityType/:entityId pages the same way, past the end too', async () => {
    for (const query of ['?limit=2', '?limit=2&offset=2', '?limit=2&offset=40', '?offset=5']) {
      await expectParity(listUrl('vehicle', CAR, query));
      await expectParity(`/api/v1/vehicles/${CAR}/photos${query}`);
    }
    await expectParity(listUrl('vehicle', CAR, '?limit=0'));
  });

  test('photos tied on sort order and upload second page by id, stable and without overlap', async () => {
    for (const id of ['ppr-tie-d', 'ppr-tie-a', 'ppr-tie-c', 'ppr-tie-e', 'ppr-tie-b']) {
      await photo(id, 'vehicle', CAR, 1);
    }
    const tiedBlock = [
      'ppr-tie-a',
      'ppr-tie-b',
      'ppr-tie-c',
      'ppr-tie-d',
      'ppr-tie-e',
      'vehicle-a',
    ];
    const expected = ['vehicle-b', ...tiedBlock, 'ppr-fallback', 'ppr-null-sync', 'ppr-no-ref'];
    for (const base of [listUrl('vehicle', CAR), `/api/v1/vehicles/${CAR}/photos`]) {
      const at = (query: string) => `${base}${query}`;
      expect(await listedIds(ctx.cookie, at(''))).toEqual(expected);
      const paged: string[] = [];
      for (let offset = 0; offset < expected.length; offset += 2) {
        const page = await listedIds(ctx.cookie, at(`?limit=2&offset=${offset}`));
        expect(await listedIds(ctx.cookie, at(`?limit=2&offset=${offset}`))).toEqual(page);
        paged.push(...page);
      }
      expect(paged).toEqual(expected);
      for (const caller of callers) {
        const dev = await answer(devApp, caller.cookie, at(''));
        const now = await answer(ctx.app, caller.cookie, at(''));
        expect({ ...now, body: byIdBody(now.body) }).toEqual({ ...dev, body: byIdBody(dev.body) });
        if (now.status !== 200) continue;
        const devIds = idsOf(dev.body);
        const nowIds = idsOf(now.body);
        const untied = devIds.filter((id) => !tiedBlock.includes(id));
        const positions = (ids: string[]) => untied.map((id) => [id, ids.indexOf(id)]);
        expect(positions(nowIds)).toEqual(positions(devIds));
      }
    }
  });

  test('GET /photos/:entityType/:entityId keeps the status and body of a caller without access', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.photo.read', 'deny');
    const seen = await expectParity(listUrl('vehicle', CAR));
    expect(seen['editor']).toBe(403);
    expect(seen['blind']).toBe(403);
    await expectParity(listUrl('vehicle', OTHER_CAR));
    await expectParity(listUrl('vehicle', 'ppr-missing-car'));
    await expectParity(listUrl('expense', 'ppr-missing-expense'));
    await expectParity(listUrl('odometer_entry', 'ppr-missing-entry'));
    await expectParity(listUrl('insurance_claim', 'ppr-missing-claim'));
    await expectParity(listUrl('not_a_type', CAR));
  });

  test('GET /photos/:entityType/:entityId/:photoId/thumbnail serves the same bytes and headers', async () => {
    for (const [key, entityId] of Object.entries(entities)) {
      for (const photoId of [`${key}-a`, `${key}-b`]) {
        await expectParity(thumbUrl(entityTypeOf(key), entityId, photoId));
      }
    }
    for (const photoId of ['ppr-fallback', 'ppr-null-sync', 'ppr-no-ref', 'ppr-editor-own']) {
      await expectParity(thumbUrl('vehicle', CAR, photoId));
    }
    const served = await expectParity(thumbUrl('vehicle', CAR, 'vehicle-a'));
    expect(served).toMatchObject({ ...ALLOWED, stranger: 404, disabled: 401, blind: 403 });
    expect((await expectParity(thumbUrl('vehicle', CAR, 'ppr-no-ref')))['owner']).toBe(422);
    const ownPhoto = await expectParity(thumbUrl('vehicle', CAR, 'ppr-editor-own'));
    expect(ownPhoto).toMatchObject({ owner: 404, editor: 200 });
  });

  test('GET /vehicles/:vehicleId/photos/:photoId/thumbnail serves the same bytes and headers', async () => {
    for (const photoId of [
      'vehicle-a',
      'vehicle-b',
      'ppr-fallback',
      'ppr-null-sync',
      'ppr-no-ref',
      'ppr-editor-own',
    ]) {
      await expectParity(carThumbUrl(CAR, photoId));
    }
    const served = await expectParity(carThumbUrl(CAR, 'vehicle-a'));
    expect(served).toMatchObject({ ...ALLOWED, stranger: 404, disabled: 401, blind: 403 });
  });

  test('a matching If-None-Match answers 304 with the same headers on both thumbnail routes', async () => {
    const etag = '"vehicle-a-101"';
    for (const url of [thumbUrl('vehicle', CAR, 'vehicle-a'), carThumbUrl(CAR, 'vehicle-a')]) {
      const seen = await expectParity(url, callers, etag);
      expect(seen['owner']).toBe(304);
      expect((await expectParity(url, callers, '"other"'))['owner']).toBe(200);
    }
  });

  test('thumbnails keep the status and body of a caller without access', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.photo.read', 'deny');
    for (const url of [thumbUrl('vehicle', CAR, 'vehicle-a'), carThumbUrl(CAR, 'vehicle-a')]) {
      const seen = await expectParity(url);
      expect(seen['editor']).toBe(403);
      expect(seen['stranger']).toBe(404);
    }
    await expectParity(thumbUrl('vehicle', OTHER_CAR, 'ppr-stranger-photo'));
    await expectParity(carThumbUrl(OTHER_CAR, 'ppr-stranger-photo'));
    await expectParity(thumbUrl('expense', 'ppr-fin', 'financial-a'));
  });

  test('a missing or mismatched photo answers with the same status on both thumbnail routes', async () => {
    const urls = [
      thumbUrl('vehicle', CAR, 'ppr-missing-photo'),
      carThumbUrl(CAR, 'ppr-missing-photo'),
      thumbUrl('vehicle', CAR, 'expense-a'),
      thumbUrl('expense', 'ppr-exp', 'vehicle-a'),
      carThumbUrl(CAR, 'ppr-stranger-photo'),
      thumbUrl('vehicle', 'ppr-missing-car', 'vehicle-a'),
      carThumbUrl('ppr-missing-car', 'vehicle-a'),
    ];
    for (const url of urls) {
      const seen = await expectParity(url);
      expect(seen['owner'], url).toBe(404);
    }
  });

  test('the ref choice matches dev when the default provider is off, gone or unset', async () => {
    const urls = ['vehicle-a', 'vehicle-b', 'ppr-fallback', 'ppr-null-sync'].map((photoId) =>
      carThumbUrl(CAR, photoId)
    );
    const owner = callers.slice(0, 1);
    await ctx.sql.run("UPDATE user_providers SET status = 'disabled' WHERE id = ?", [
      FAKE_PROVIDER_ID,
    ]);
    for (const url of urls) await expectParity(url, owner);
    await ctx.sql.run('UPDATE user_preferences SET storage_config = ? WHERE user_id = ?', [
      JSON.stringify({ defaults: { vehicle_photos: 'ppr-prov-gone' }, providerCategories: {} }),
      ctx.user.id,
    ]);
    for (const url of urls) await expectParity(url, owner);
    await ctx.sql.run('UPDATE user_preferences SET storage_config = NULL WHERE user_id = ?', [
      ctx.user.id,
    ]);
    for (const url of urls) await expectParity(url, owner);
    await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [ctx.user.id]);
    for (const url of urls) await expectParity(url, owner);
  });

  test('readPhotoBytes picks the same ref as dev', async () => {
    const ids = [
      'vehicle-a',
      'vehicle-b',
      'ppr-fallback',
      'ppr-null-sync',
      'expense-a',
      'insurance_policy-b',
    ];
    for (const id of ids) {
      const row = {
        id,
        userId: ctx.user.id,
        entityType: id.startsWith('expense')
          ? 'expense'
          : id.startsWith('insurance')
            ? 'insurance_policy'
            : 'vehicle',
      };
      expect((await readPhotoBytes(row)).toString(), id).toBe(
        (await devReadPhotoBytes(row)).toString()
      );
    }
    const noRef = { id: 'ppr-no-ref', userId: ctx.user.id, entityType: 'vehicle' };
    await expect(readPhotoBytes(noRef)).rejects.toThrow('no storage provider is configured');
    await expect(devReadPhotoBytes(noRef)).rejects.toThrow('no storage provider is configured');
  });

  test('the default provider ref wins, then the newest synced active ref', async () => {
    const bytes = async (photoId: string) =>
      (
        await ctx.app.request(carThumbUrl(CAR, photoId), { headers: { cookie: ctx.cookie } })
      ).text();
    expect(await bytes('vehicle-a')).toBe(`vehicle-a on ${FAKE_PROVIDER_ID}`);
    expect(await bytes('vehicle-b')).toBe(`vehicle-b on ${BACKUP}`);
    expect(await bytes('ppr-fallback')).toBe(`ppr-fallback on ${OLD}`);
  });

  test('tied synced times fall back to the lowest ref id, not the lowest provider id, on both databases', async () => {
    expect(BACKUP < OLD).toBe(true);
    await photo('ppr-tied', 'vehicle', CAR, 6);
    await ref('ppr-tied', BACKUP, BASE + 70, 'active', 'ppr-ref-z');
    await ref('ppr-tied', OLD, BASE + 70, 'active', 'ppr-ref-a');
    await photo('ppr-tied-flip', 'vehicle', CAR, 7);
    await ref('ppr-tied-flip', OLD, BASE + 70, 'active', 'ppr-ref-y');
    await ref('ppr-tied-flip', BACKUP, BASE + 70, 'active', 'ppr-ref-b');
    const bytes = async (url: string) =>
      (await ctx.app.request(url, { headers: { cookie: ctx.cookie } })).text();
    for (const url of [carThumbUrl(CAR, 'ppr-tied'), thumbUrl('vehicle', CAR, 'ppr-tied')]) {
      expect(await bytes(url)).toBe(`ppr-tied on ${OLD}`);
    }
    for (const url of [
      carThumbUrl(CAR, 'ppr-tied-flip'),
      thumbUrl('vehicle', CAR, 'ppr-tied-flip'),
    ]) {
      expect(await bytes(url)).toBe(`ppr-tied-flip on ${BACKUP}`);
    }
    const row = { userId: ctx.user.id, entityType: 'vehicle' };
    expect((await readPhotoBytes({ ...row, id: 'ppr-tied' })).toString()).toBe(
      `ppr-tied on ${OLD}`
    );
  });

  test('a configured default provider that fails to open answers like dev, even with a readable fallback ref', async () => {
    const registry = getStorageProviderRegistry();
    registry.createProviderInstance = async (row) => {
      if (row.id === FAKE_PROVIDER_ID) throw new Error('provider offline');
      return storage.provider;
    };
    const owner = callers.slice(0, 1);
    for (const photoId of ['vehicle-a', 'vehicle-b', 'ppr-fallback']) {
      for (const url of [carThumbUrl(CAR, photoId), thumbUrl('vehicle', CAR, photoId)]) {
        const seen = await expectParity(url, owner);
        expect(seen['owner'], url).toBe(500);
      }
    }
    const fallback = { id: 'vehicle-b', userId: ctx.user.id, entityType: 'vehicle' };
    await expect(readPhotoBytes(fallback)).rejects.toThrow('provider offline');
    await expect(devReadPhotoBytes(fallback)).rejects.toThrow('provider offline');
  });

  test('a provider disconnected while the default provider opens is not served, as on dev', async () => {
    await photo('ppr-sole', 'vehicle', CAR, 8);
    const photoIds = ['ppr-sole', 'vehicle-a'];
    const disconnect = async () => {
      await ctx.sql.run('DELETE FROM photo_refs WHERE provider_id = ?', [FAKE_PROVIDER_ID]);
      await ctx.sql.run('DELETE FROM user_providers WHERE id = ?', [FAKE_PROVIDER_ID]);
    };
    const reconnect = async () => {
      await disconnect();
      await provider(FAKE_PROVIDER_ID, ctx.user.id);
      for (const photoId of photoIds) await ref(photoId, FAKE_PROVIDER_ID, BASE);
    };
    let armed = false;
    getStorageProviderRegistry().createProviderInstance = async (row) => {
      if (armed && row.id === FAKE_PROVIDER_ID) {
        armed = false;
        await disconnect();
      }
      return storage.provider;
    };
    const answerDisconnecting = async (app: App, url: string) => {
      await reconnect();
      armed = true;
      const answered = await answer(app, ctx.cookie, url);
      expect(armed, url).toBe(false);
      return answered;
    };
    for (const photoId of photoIds) {
      for (const url of [carThumbUrl(CAR, photoId), thumbUrl('vehicle', CAR, photoId)]) {
        const expected = await answerDisconnecting(devApp, url);
        const actual = await answerDisconnecting(ctx.app, url);
        expect({ url, ...actual }).toEqual({ url, ...expected });
        expect(actual.status, url).toBe(photoId === 'ppr-sole' ? 422 : 200);
      }
    }
    const sole = { id: 'ppr-sole', userId: ctx.user.id, entityType: 'vehicle' };
    for (const read of [devReadPhotoBytes, readPhotoBytes]) {
      await reconnect();
      armed = true;
      await expect(read(sole)).rejects.toThrow('no storage provider is configured');
      expect(armed).toBe(false);
    }
  });

  test('the owner disconnecting its only provider after the ref is chosen gets dev refusal on both thumbnail routes', async () => {
    await ctx.sql.run('DELETE FROM photo_refs WHERE provider_id IN (?, ?)', [BACKUP, OLD]);
    await ctx.sql.run('DELETE FROM user_providers WHERE id IN (?, ?)', [BACKUP, OLD]);
    await photo('ppr-sole', 'vehicle', CAR, 8);
    const reconnect = async () => {
      await ctx.sql.run('DELETE FROM photo_refs WHERE photo_id = ?', ['ppr-sole']);
      await ctx.sql.run('DELETE FROM user_providers WHERE id = ?', [FAKE_PROVIDER_ID]);
      await provider(FAKE_PROVIDER_ID, ctx.user.id);
      await ref('ppr-sole', FAKE_PROVIDER_ID, BASE);
    };
    const disconnect = async () => {
      await ctx.sql.run('DELETE FROM photo_refs WHERE provider_id = ?', [FAKE_PROVIDER_ID]);
      await ctx.sql.run('DELETE FROM user_providers WHERE id = ?', [FAKE_PROVIDER_ID]);
    };
    const devDb = appContext().asyncDb as unknown as { select: (...args: unknown[]) => unknown };
    const devSelect = devDb.select;
    let devRefRead = false;
    let disconnectBeforeDevProviderRead = false;
    devDb.select = function (...args: unknown[]) {
      const builder = devSelect.apply(this, args) as { from: (table: unknown) => unknown };
      const from = builder.from;
      builder.from = (table: unknown) => {
        const query = from.call(builder, table) as { execute: () => Promise<unknown> };
        if (!disconnectBeforeDevProviderRead) return query;
        if (table === photoRefs) devRefRead = true;
        if (table !== userProviders || !devRefRead) return query;
        disconnectBeforeDevProviderRead = false;
        const execute = query.execute.bind(query);
        query.execute = async () => {
          await disconnect();
          return execute();
        };
        return query;
      };
      return builder;
    };
    const findServing = PhotoRefRepository.prototype.findServing;
    let disconnectAfterRefChoice = false;
    PhotoRefRepository.prototype.findServing = async function (photoId, ownerId) {
      const serving = await findServing.call(this, photoId, ownerId);
      if (disconnectAfterRefChoice) {
        disconnectAfterRefChoice = false;
        await disconnect();
      }
      return serving;
    };
    try {
      for (const caller of callers.slice(0, 2)) {
        for (const url of [carThumbUrl(CAR, 'ppr-sole'), thumbUrl('vehicle', CAR, 'ppr-sole')]) {
          await reconnect();
          devRefRead = false;
          disconnectBeforeDevProviderRead = true;
          const expected = await answer(devApp, caller.cookie, url);
          expect(disconnectBeforeDevProviderRead, url).toBe(false);
          await reconnect();
          disconnectAfterRefChoice = true;
          const actual = await answer(ctx.app, caller.cookie, url);
          expect(disconnectAfterRefChoice, url).toBe(false);
          expect({ who: caller.name, url, ...actual }).toEqual({
            who: caller.name,
            url,
            ...expected,
          });
          expect(actual.status, url).toBe(404);
        }
      }
    } finally {
      devDb.select = devSelect;
      PhotoRefRepository.prototype.findServing = findServing;
    }
  });

  test('every read route makes fewer round trips than dev', async () => {
    const urls = [carThumbUrl(CAR, 'vehicle-a')];
    for (const [key, entityId] of Object.entries(entities)) {
      urls.push(listUrl(entityTypeOf(key), entityId));
      urls.push(thumbUrl(entityTypeOf(key), entityId, `${key}-a`));
    }
    const counts = [];
    for (const url of urls) counts.push({ url, ...(await roundTrips(ctx.cookie, url)) });
    for (const { url, dev, now } of counts) expect(now, url).toBeLessThan(dev);
  });

  test('the budgeted scenarios measure these round trips, dev then now, on both databases', async () => {
    const scenarios = [
      ['owned car with two or more photos', ctx.cookie, listUrl('vehicle', CAR)],
      ['owner, default provider', ctx.cookie, thumbUrl('vehicle', CAR, 'vehicle-a')],
      ['viewer, default provider', m.viewer.cookie, thumbUrl('vehicle', CAR, 'vehicle-a')],
      ['owner, default provider', ctx.cookie, carThumbUrl(CAR, 'vehicle-a')],
      ['viewer, default provider', m.viewer.cookie, carThumbUrl(CAR, 'vehicle-a')],
    ] as const;
    const measured: unknown[] = [];
    for (const [name, cookie, url] of scenarios) {
      measured.push({ name, url, ...(await roundTrips(cookie, url)) });
    }
    expect(measured).toEqual(SCENARIO_COUNTS);
  });

  test('a denied request runs only the authorization lookup, never a photo, ref or provider read', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.photo.read', 'deny');
    const denied: { who: Invitee | Caller; url: string; status: number }[] = [];
    for (const url of [
      listUrl('vehicle', CAR),
      thumbUrl('vehicle', CAR, 'vehicle-a'),
      carThumbUrl(CAR, 'vehicle-a'),
    ]) {
      denied.push({ who: m.editor, url, status: 403 }, { who: blind, url, status: 403 });
      denied.push({ who: m.stranger, url, status: 404 });
    }
    for (const url of [
      listUrl('expense', 'ppr-fin'),
      thumbUrl('expense', 'ppr-fin', 'financial-a'),
    ]) {
      denied.push({ who: m.viewer, url, status: 404 });
    }
    for (const { who, url, status } of denied) {
      const send = (app: App) => async () => app.request(url, { headers: { cookie: who.cookie } });
      const dev = await traceRequest(send(devApp));
      const now = await traceRequest(send(ctx.app));
      expect({ url, status: now.status }).toEqual({ url, status });
      expect({ url, sql: now.sql }).toEqual({ url, sql: dev.sql });
      expect(
        now.sql.filter((text) => SERVING_DATA.test(text)),
        url
      ).toEqual([]);
    }
    for (const url of new Set(denied.map((entry) => entry.url))) {
      const served = await traceRequest(async () =>
        ctx.app.request(url, { headers: { cookie: ctx.cookie } })
      );
      expect(served.status, url).toBe(200);
      expect(
        served.sql.some((text) => SERVING_DATA.test(text)),
        url
      ).toBe(true);
    }
  });

  test('every access check runs fresh, with the SQL of dev, before the same data reads', async () => {
    const urls = [carThumbUrl(CAR, 'vehicle-a')];
    for (const key of ['vehicle', 'expense', 'odometer_entry', 'insurance_claim']) {
      const entityId = entities[key] as string;
      urls.push(listUrl(key, entityId), thumbUrl(key, entityId, `${key}-a`));
    }
    const cases = callers
      .slice(0, 4)
      .flatMap((caller) =>
        urls.flatMap((url) => [undefined, '"vehicle-a-101"'].map((etag) => ({ caller, url, etag })))
      );
    for (const { caller, url, etag } of cases) {
      const headers = { cookie: caller.cookie, ...(etag ? { 'if-none-match': etag } : {}) };
      const send = (app: App) => async () => app.request(url, { headers });
      const shape = (trace: QueryTrace) => ({
        who: caller.name,
        url,
        status: trace.status,
        sql: accessShape(trace.sql),
      });
      const dev = await traceRequest(send(devApp));
      expect(shape(await traceRequest(send(ctx.app)))).toEqual(shape(dev));
    }
  });

  test('a share revoked after authorize loses the photos, as on dev', async () => {
    const page = { limit: 20, offset: 0 };
    const viewer = m.viewer.id;
    expect((await listPhotosForEntity('vehicle', CAR, viewer, page)).totalCount).toBe(5);
    await ctx.sql.run('DELETE FROM role_assignments WHERE user_id = ? AND scope_id = ?', [
      viewer,
      CAR,
    ]);
    await ctx.sql.run('DELETE FROM vehicle_shares WHERE shared_with_id = ? AND vehicle_id = ?', [
      viewer,
      CAR,
    ]);
    for (const [entityType, entityId, photoId] of [
      ['vehicle', CAR, 'vehicle-a'],
      ['expense', 'ppr-exp', 'expense-a'],
      ['odometer_entry', 'ppr-odo', 'odometer_entry-a'],
    ] as const) {
      const dev = await devListPhotosForEntity(entityType, entityId, viewer, page).catch(
        (error: Error) => error.message
      );
      expect(dev).toBe('Vehicle not found');
      await expect(listPhotosForEntity(entityType, entityId, viewer, page)).rejects.toThrow(dev);
      await expect(
        getPhotoServeMetadataForEntity(entityType, entityId, photoId, viewer)
      ).rejects.toThrow(dev);
      await expect(
        getPhotoThumbnailForEntity(entityType, entityId, photoId, viewer)
      ).rejects.toThrow(dev);
      await expect(devRequireEntityPhoto(entityType, entityId, photoId, viewer)).rejects.toThrow(
        dev
      );
    }
  });
});
