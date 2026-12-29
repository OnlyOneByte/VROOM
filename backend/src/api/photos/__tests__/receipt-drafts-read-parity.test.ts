import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import { permissionOverrides } from '../../../db/schema';
import { errorHandler, optionalAuth } from '../../../middleware';
import { routeGuard } from '../../../permissions/route-guard';
import {
  FakePhotosStore,
  makeFakePhotosClient,
} from '../../../test-helpers/fake-google-photos-client';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import { GooglePhotosService } from '../../providers/services/google-photos-service';
import { clearReceiptDraftCache } from '../receipt-draft-cache';
import { setPhotosServiceBuilderForTest } from '../receipt-drafts-route';
import {
  DEV_REFERENCE_SHA,
  routes as devReceiptDraftRoutes,
  setPhotosServiceBuilderForTest as setDevPhotosServiceBuilderForTest,
} from './reference/dev-receipt-drafts-route';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const PATH = '/api/v1/photos/receipt-drafts';
const PHOTOS_PROVIDER = 'rd-photos-provider';
const CAR = 'rd-car';
const VLM_REPLY = '{"amount": 23.45, "category": "fuel", "vendor": "Shell"}';
const realFetch = globalThis.fetch;

const referenceApp = new Hono();
referenceApp.onError(errorHandler);
referenceApp.use('/api/*', optionalAuth);
referenceApp.use('/api/*', routeGuard);
referenceApp.route('/api/v1/photos', devReceiptDraftRoutes);

let ctx: TestApp;
let store: FakePhotosStore;

beforeEach(async () => {
  ctx = await createTestApp({ id: 'rd-owner', email: 'rd-owner@test.invalid', displayName: 'Rae' });
  setSystemTime(NOW);
  store = new FakePhotosStore();
  const fakeService = () =>
    new GooglePhotosService('rd-token', makeFakePhotosClient(store), 'album-vroom');
  setPhotosServiceBuilderForTest(fakeService);
  setDevPhotosServiceBuilderForTest(fakeService);
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: VLM_REPLY } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setPhotosServiceBuilderForTest(null);
  setDevPhotosServiceBuilderForTest(null);
  clearReceiptDraftCache();
  globalThis.fetch = realFetch;
  setSystemTime();
  ctx.close();
});

async function seedPhotosProvider(): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
     VALUES (?, ?, 'storage', 'google-photos', 'Rae photos', '', ?, 'active')`,
    [PHOTOS_PROVIDER, ctx.user.id, JSON.stringify({ albumId: 'album-vroom' })]
  );
}

async function seedVlmProvider(): Promise<void> {
  const res = await ctx.authed('POST', '/api/v1/providers', {
    domain: 'vlm',
    providerType: 'openai-compatible',
    displayName: 'Rae VLM',
    credentials: { apiKey: ['rd', 'vlm', 'key'].join('-') },
    config: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
  });
  expect(res.status, await res.clone().text()).toBe(201);
}

async function seedImportedPhoto(photoId: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Honda', 'Civic', 2020)",
    [CAR, ctx.user.id]
  );
  await ctx.sql.run(
    `INSERT INTO expenses (id, user_id, vehicle_id, category, expense_amount, date, client_id)
     VALUES ('rd-imported', ?, ?, 'misc', 1000, 1710900000, ?)`,
    [ctx.user.id, CAR, `photos:${photoId}`]
  );
}

type Draft = { photoId: string } & Record<string, unknown>;
type Envelope = { success: boolean; data?: { drafts: Draft[] } } & Record<string, unknown>;

async function answer(app: Hono) {
  clearReceiptDraftCache();
  let res: Response | undefined;
  const trace = await traceRequest(async () => {
    res = await app.request(PATH, {
      headers: { Cookie: ctx.cookie, 'Sec-Fetch-Site': 'same-origin' },
    });
    return res.clone() as Response;
  });
  const response = res as Response;
  return { status: response.status, body: (await response.json()) as Envelope, trace };
}

async function compareWithDev(status: number) {
  const dev = await answer(referenceApp);
  const mine = await answer(ctx.app);
  expect(dev.status).toBe(status);
  expect(mine.status).toBe(dev.status);
  expect(mine.body).toEqual(dev.body);
  expect(mine.trace.sql).toEqual(dev.trace.sql);
  expect(mine.trace.roundTrips).toBe(dev.trace.roundTrips);
  return mine;
}

const readsProviders = (sql: string[]) => sql.some((text) => /from "user_providers"/i.test(text));

describe(`GET ${PATH} answers as dev ${DEV_REFERENCE_SHA.slice(0, 7)} did`, () => {
  test('drafts for the photos not yet imported, over two search pages, match dev by photo id with the same statements and round trips', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    const ids = store.seedSearchablePhotos(
      [{ filename: 'a.jpg' }, { filename: 'b.jpg' }, { filename: 'c.jpg' }],
      2
    );
    await seedImportedPhoto(ids[0] as string);
    const mine = await compareWithDev(200);
    const drafts = mine.body.data?.drafts ?? [];
    expect(drafts.map((draft) => draft.photoId)).toEqual([ids[1], ids[2]]);
    for (const draft of drafts) expect(draft.draft).toEqual(JSON.parse(VLM_REPLY));
    expect(mine.trace.sql.filter((text) => /from "expenses"/i.test(text))).toHaveLength(2);
    expect(mine.trace.roundTrips).toBe(6);
  });

  test('one search page makes the 5 round trips the budget holds, as on dev', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    store.seedSearchablePhotos([{ filename: 'a.jpg' }]);
    const mine = await compareWithDev(200);
    expect(mine.body.data?.drafts).toHaveLength(1);
    expect(mine.trace.roundTrips).toBe(5);
  });

  test('a caller denied the assistant gets the same 403 and body as dev, before any provider is read', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    store.seedSearchablePhotos([{ filename: 'a.jpg' }]);
    await appContext().asyncDb.insert(permissionOverrides).values({
      id: 'rd-deny-assistant',
      userId: ctx.user.id,
      scope: 'server',
      permission: 'account.assistant.use',
      effect: 'deny',
    });
    const mine = await compareWithDev(403);
    expect(readsProviders(mine.trace.sql)).toBe(false);
  });

  test('a caller with no Google Photos connected gets the same 400 and body as dev', async () => {
    await seedVlmProvider();
    const mine = await compareWithDev(400);
    expect(mine.body).toMatchObject({ success: false });
  });

  test('a disabled Google Photos connection is treated as missing, with the same 400 and body as dev', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    await ctx.sql.run("UPDATE user_providers SET status = 'disabled' WHERE id = ?", [
      PHOTOS_PROVIDER,
    ]);
    await compareWithDev(400);
  });
});
