import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FakePhotosStore,
  makeFakePhotosClient,
  photosApiError,
} from '../../../test-helpers/fake-google-photos-client';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { encrypt } from '../../../utils/encryption';
import { stopLocalOcr } from '../../providers/domains/vlm/local-ocr';
import {
  classifyPhotosApiError,
  GooglePhotosService,
} from '../../providers/services/google-photos-service';
import { clearReceiptDraftCache } from '../receipt-draft-cache';
import { setPhotosServiceBuilderForTest } from '../receipt-drafts-route';
import type { ReceiptDraftItem } from '../receipt-drafts-service';

let ctx: TestApp;
let store: FakePhotosStore;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  ctx = await createTestApp();
  store = new FakePhotosStore();
  setPhotosServiceBuilderForTest(
    () => new GooglePhotosService('fake-token', makeFakePhotosClient(store), 'album-vroom')
  );
}, SETUP_TIMEOUT_MS);
afterAll(stopLocalOcr);

afterEach(() => {
  setPhotosServiceBuilderForTest(null);
  clearReceiptDraftCache();
  globalThis.fetch = realFetch;
  ctx.close();
});

function stubVlm(content: string): void {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      // biome-ignore lint/suspicious/noExplicitAny: test fetch stub.
    })) as any;
}

async function seedVlmProvider(): Promise<void> {
  const res = await ctx.authed('POST', '/api/v1/providers', {
    domain: 'vlm',
    providerType: 'openai-compatible',
    displayName: 'My VLM',
    credentials: { apiKey: 'sk-vlm' },
    config: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
  });
  expect(res.status, await res.clone().text()).toBe(201);
}

function photosSecret(plain: unknown): string {
  return encrypt(JSON.stringify(plain), {
    rowId: 'photos-prov-1',
    userId: ctx.user.id,
    domain: 'storage',
  });
}

async function seedPhotosProvider(
  credentials = photosSecret({ refreshToken: 'refresh-token-abc' })
): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
     VALUES (?, ?, 'storage', 'google-photos', 'My Photos', ?, ?, 'active')`,
    ['photos-prov-1', ctx.user.id, credentials, JSON.stringify({ albumId: 'album-vroom' })]
  );
}

async function getDrafts(): Promise<{ status: number; drafts: ReceiptDraftItem[] }> {
  const res = await ctx.authed('GET', '/api/v1/photos/receipt-drafts');
  if (res.status !== 200) return { status: res.status, drafts: [] };
  const body = await json<DataEnvelope<{ drafts: ReceiptDraftItem[] }>>(res);
  return { status: res.status, drafts: body.data.drafts };
}

describe('GET /api/v1/photos/receipt-drafts', () => {
  test('no google-photos provider → 400 with an actionable message', async () => {
    await seedVlmProvider();
    const res = await ctx.authed('GET', '/api/v1/photos/receipt-drafts');
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/Google Photos|Settings/i);
  });

  test('a google-photos provider but no vlm provider → drafts come from the built-in text reader', async () => {
    await seedPhotosProvider();
    store.seedSearchablePhotos([
      {
        filename: 'fuel.png',
        mimeType: 'image/png',
        bytes: readFileSync(
          join(
            import.meta.dir,
            '../../../test-helpers/provider-contracts/fixtures/receipt-fuel-eu.png'
          )
        ),
      },
    ]);
    const { status, drafts } = await getDrafts();
    expect(status).toBe(200);
    expect(drafts.map((d) => d.draft.amount)).toEqual([75.44]);
  }, 60_000);

  test('a google-photos provider without a usable refresh token → 400 asking to reconnect', async () => {
    setPhotosServiceBuilderForTest(null);
    await seedVlmProvider();
    for (const credentials of [photosSecret({}), 'not-encrypted']) {
      await ctx.sql.run(`DELETE FROM user_providers WHERE id = 'photos-prov-1'`);
      await seedPhotosProvider(credentials);
      const res = await ctx.authed('GET', '/api/v1/photos/receipt-drafts');
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/re-connect|decrypt provider credentials/i);
    }
  });

  test('both providers present → a clean sweep returns one draft per app-created photo, persists nothing', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    store.seedSearchablePhotos([{ filename: 'r1.jpg' }, { filename: 'r2.jpg' }]);
    stubVlm('{"amount": 23.45, "category": "fuel", "vendor": "Shell"}');

    const { status, drafts } = await getDrafts();
    expect(status).toBe(200);
    expect(drafts).toHaveLength(2);
    expect(drafts[0]?.draft.amount).toBe(23.45);
    expect(drafts[0]?.thumbnailUrl).toContain(drafts[0]?.photoId);
    const count = ((await ctx.sql.get('SELECT COUNT(*) as n FROM expenses')) as { n: number }).n;
    expect(count).toBe(0);
  });

  test('Google Photos is found when Drive and S3 are connected too, whichever row comes first', async () => {
    for (const [id, type] of [
      ['drive-prov-1', 'google-drive'],
      ['s3-prov-1', 's3'],
    ]) {
      await ctx.sql.run(
        `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
         VALUES (?, ?, 'storage', ?, ?, 'x', '{}', 'active')`,
        [id, ctx.user.id, type, type]
      );
    }
    await seedPhotosProvider();
    await seedVlmProvider();
    store.seedSearchablePhotos([{ filename: 'r1.jpg' }]);
    stubVlm('{"amount": 10, "category": "fuel"}');

    const { status, drafts } = await getDrafts();
    expect(status).toBe(200);
    expect(drafts).toHaveLength(1);
  });

  test('an already-imported photo is filtered out', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    const ids = store.seedSearchablePhotos([{ filename: 'a.jpg' }, { filename: 'b.jpg' }]);
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2020 });
    stubVlm('{"amount": 10}');
    await ctx.sql.run(
      `INSERT INTO expenses (id, user_id, vehicle_id, category, expense_amount, date, client_id)
       VALUES ('exp-imported', ?, ?, 'misc', 1000, 1777593600, ?)`,
      [ctx.user.id, vehicleId, `photos:${ids[0]}`]
    );

    const { status, drafts } = await getDrafts();
    expect(status).toBe(200);
    expect(drafts.map((d) => d.photoId)).toEqual([ids[1]]);
  });

  test("another account's import of the same photo id does not hide it", async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    const ids = store.seedSearchablePhotos([{ filename: 'a.jpg' }]);
    stubVlm('{"amount": 10}');
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('other-user', 'o@test.invalid', 'Other')"
    );
    await ctx.sql.run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('veh-o', 'other-user', 'Kia', 'Rio', 2019)"
    );
    await ctx.sql.run(
      `INSERT INTO expenses (id, user_id, vehicle_id, category, expense_amount, date, client_id)
       VALUES ('exp-other', 'other-user', 'veh-o', 'misc', 1000, 1777593600, ?)`,
      [`photos:${ids[0]}`]
    );

    const { drafts } = await getDrafts();
    expect(drafts.map((d) => d.photoId)).toEqual([ids[0]]);
  });

  test('a Photos transport failure → 502 (honest, never a faked empty result)', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    store.seedSearchablePhotos([{ filename: 'x.jpg' }]);
    store.injectFault('searchMediaItems', photosApiError(503, 'Google Photos API 503'));
    const res = await ctx.authed('GET', '/api/v1/photos/receipt-drafts');
    expect(res.status).toBe(502);
    expect(await res.text()).toMatch(/Could not read|try again/i);
    const count = ((await ctx.sql.get('SELECT COUNT(*) as n FROM expenses')) as { n: number }).n;
    expect(count).toBe(0);
  });

  test('opening the import again reuses the drafts already read, without scanning again', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    store.seedSearchablePhotos([{ filename: 'r1.jpg' }, { filename: 'r2.jpg' }]);
    let scans = 0;
    globalThis.fetch = (async () => {
      scans++;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"amount": 9}' } }] }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
      // biome-ignore lint/suspicious/noExplicitAny: test fetch stub.
    }) as any;

    const first = await getDrafts();
    const second = await getDrafts();
    expect(first.drafts.map((d) => d.draft.amount)).toEqual([9, 9]);
    expect(second.drafts).toEqual(first.drafts);
    expect(scans).toBe(2);
  });

  test('editing the AI provider scans the photos again instead of reusing old drafts', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    store.seedSearchablePhotos([{ filename: 'r1.jpg' }]);
    stubVlm('{"amount": 9}');
    expect((await getDrafts()).drafts[0]?.draft.amount).toBe(9);

    await ctx.sql.run(
      "UPDATE user_providers SET updated_at = updated_at + 60 WHERE domain = 'vlm' AND user_id = ?",
      [ctx.user.id]
    );
    stubVlm('{"amount": 11}');
    expect((await getDrafts()).drafts[0]?.draft.amount).toBe(11);
  });

  test('a Google Photos quota error stops the run with one clear message', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    store.seedSearchablePhotos([{ filename: 'a.jpg' }]);
    store.injectFault('searchMediaItems', classifyPhotosApiError(429, 'Too Many Requests'));
    const res = await ctx.authed('GET', '/api/v1/photos/receipt-drafts');
    expect(res.status).toBe(503);
    expect(await res.text()).toMatch(/Google Photos is limiting requests/);
  });

  test('a rejected AI key stops the run with a message that says so', async () => {
    await seedPhotosProvider();
    await seedVlmProvider();
    store.seedSearchablePhotos([{ filename: 'a.jpg' }, { filename: 'b.jpg' }]);
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('nope', { status: 401 });
      // biome-ignore lint/suspicious/noExplicitAny: test fetch stub.
    }) as any;
    const res = await ctx.authed('GET', '/api/v1/photos/receipt-drafts');
    expect(res.status).toBe(502);
    expect(await res.text()).toMatch(/didn't accept its key/);
    expect(calls).toBe(1);
  });

  test('an unauthenticated request is rejected (401)', async () => {
    const res = await ctx.anon('GET', '/api/v1/photos/receipt-drafts');
    expect(res.status).toBe(401);
  });
});
