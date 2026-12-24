import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { countStatements } from '../../../db/statement-count';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';

const SYNC_STATUS_MAX_STATEMENTS = ON_POSTGRES ? 8 : 9;

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const PROVIDER_RESPONSE_KEYS = [
  'id',
  'domain',
  'providerType',
  'displayName',
  'status',
  'config',
  'secretsSet',
  'lastSyncAt',
  'lastErrorCode',
  'lastCheckedAt',
  'createdAt',
].sort();

interface ProviderResponse {
  id: string;
  domain: string;
  providerType: string;
  displayName: string;
  status: string;
  config: Record<string, unknown>;
  lastSyncAt: string | null;
  createdAt: string | null;
}

async function createProvider(
  over: Partial<{ domain: string; displayName: string }> = {}
): Promise<ProviderResponse> {
  const res = await ctx.authed('POST', '/api/v1/providers', {
    domain: over.domain ?? 'storage',
    providerType: 's3',
    displayName: over.displayName ?? 'Test S3 Storage',
    credentials: { accessKeyId: 'AKIA-test', secretAccessKey: 'super-secret-value' },
    config: { endpoint: 'https://s3.example.com', bucket: 'b', region: 'us-east-1' },
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<ProviderResponse>>(res)).data;
}

describe('POST /api/v1/providers — create', () => {
  test('creates a fake provider (201) with the exact response key shape', async () => {
    const data = await createProvider();
    expect(Object.keys(data).sort()).toEqual(PROVIDER_RESPONSE_KEYS);
    expect(data.id).toBeTruthy();
    expect(data.providerType).toBe('s3');
    expect(data.domain).toBe('storage');
    expect(data.displayName).toBe('Test S3 Storage');
    expect(data.status).toBe('active');
    expect(data.config).toEqual({
      endpoint: 'https://s3.example.com',
      bucket: 'b',
      region: 'us-east-1',
    });
  });

  test('rejects an S3 create whose config is missing endpoint/bucket/region (400, not a broken 201)', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'storage',
      providerType: 's3',
      displayName: 'Incomplete S3',
      credentials: { accessKeyId: 'k', secretAccessKey: 's' },
      config: { bucket: 'b' },
    });
    expect(res.status).toBe(400);
    const list = await ctx.authed('GET', '/api/v1/providers');
    expect((await json<DataEnvelope<ProviderResponse[]>>(list)).data).toHaveLength(0);
  });

  test('rejects an S3 create with NO config at all (400)', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'storage',
      providerType: 's3',
      displayName: 'No-config S3',
      credentials: { accessKeyId: 'k', secretAccessKey: 's' },
    });
    expect(res.status).toBe(400);
  });

  test('NEVER echoes credentials back in the response (security invariant)', async () => {
    const data = await createProvider();
    expect(JSON.stringify(data)).not.toContain('super-secret-value');
    expect('credentials' in data).toBe(false);
  });

  test('rejects an unauthenticated create (401)', async () => {
    const res = await ctx.anon('POST', '/api/v1/providers', {
      domain: 'storage',
      providerType: 's3',
      displayName: 'Unauthed',
      credentials: {},
    });
    expect(res.status).toBe(401);
  });

  test("rejects the reserved 'auth' domain (400)", async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'auth',
      providerType: 's3',
      displayName: 'Bad',
      credentials: {},
    });
    expect(res.status).toBe(400);
  });

  test('rejects an unknown or oversized domain (400) and stores nothing', async () => {
    for (const domain of ['junk', 's'.repeat(10_000)]) {
      const res = await ctx.authed('POST', '/api/v1/providers', {
        domain,
        providerType: 's3',
        displayName: 'Bad',
        credentials: { accessKeyId: 'AKIA-test', secretAccessKey: 'secret' },
        config: { endpoint: 'https://s3.example.com', bucket: 'b', region: 'us-east-1' },
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'ValidationError'
      );
    }
    expect(await ctx.sql.get('SELECT count(*) AS n FROM user_providers')).toEqual({ n: 0 });
  });

  test('rejects an invalid providerType (400 via zValidator)', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'storage',
      providerType: 'not-a-provider',
      displayName: 'Bad',
      credentials: {},
    });
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v1/providers — list', () => {
  test('lists the user providers with the exact response key shape (no credentials)', async () => {
    await createProvider({ displayName: 'P1' });
    const res = await ctx.authed('GET', '/api/v1/providers');
    expect(res.status).toBe(200);
    const body = await json<DataEnvelope<ProviderResponse[]>>(res);
    expect(body.data.length).toBe(1);
    const [row] = body.data;
    expect(Object.keys(row).sort()).toEqual(PROVIDER_RESPONSE_KEYS);
    expect(JSON.stringify(body.data)).not.toContain('super-secret-value');
  });

  test('empty list for a user with no providers (200, [])', async () => {
    const res = await ctx.authed('GET', '/api/v1/providers');
    expect(res.status).toBe(200);
    const body = await json<DataEnvelope<ProviderResponse[]>>(res);
    expect(body.data).toEqual([]);
  });

  test('filters by the ?domain query param', async () => {
    await createProvider({ domain: 'storage', displayName: 'Storage one' });
    const res = await ctx.authed('GET', '/api/v1/providers?domain=nonexistent');
    const body = await json<DataEnvelope<ProviderResponse[]>>(res);
    expect(body.data).toEqual([]);
  });

  test('rejects an unauthenticated list (401)', async () => {
    const res = await ctx.anon('GET', '/api/v1/providers');
    expect(res.status).toBe(401);
  });
});

describe('PUT /api/v1/providers/:id — update', () => {
  test('updates displayName + config, returns the exact response key shape (no credentials)', async () => {
    const created = await createProvider({ displayName: 'Before' });
    const newConfig = { endpoint: 'https://s3.example.com', bucket: 'b2', region: 'us-west-2' };
    const res = await ctx.authed('PUT', `/api/v1/providers/${created.id}`, {
      displayName: 'After',
      config: newConfig,
    });
    expect(res.status).toBe(200);
    const data = (await json<DataEnvelope<ProviderResponse>>(res)).data;
    expect(Object.keys(data).sort()).toEqual(PROVIDER_RESPONSE_KEYS);
    expect(data.displayName).toBe('After');
    expect(data.config).toEqual(newConfig);
    expect(JSON.stringify(data)).not.toContain('credentials');
  });

  test('rejects a PUT that swaps an S3 provider to an INCOMPLETE config (400, the sibling)', async () => {
    const created = await createProvider();
    const res = await ctx.authed('PUT', `/api/v1/providers/${created.id}`, {
      config: { bucket: 'b' },
    });
    expect(res.status).toBe(400);
    const list = (
      await json<DataEnvelope<ProviderResponse[]>>(await ctx.authed('GET', '/api/v1/providers'))
    ).data;
    const after = list.find((p) => p.id === created.id);
    expect(after?.config).toEqual({
      endpoint: 'https://s3.example.com',
      bucket: 'b',
      region: 'us-east-1',
    });
  });

  test("404s another user's provider (ownership-scoped, no existence leak)", async () => {
    const created = await createProvider();
    const other = await createTestApp();
    const res = await other.authed('PUT', `/api/v1/providers/${created.id}`, {
      displayName: 'hijack',
    });
    expect(res.status).toBe(404);
    other.close();
  });

  test('404s a non-existent provider id', async () => {
    const res = await ctx.authed('PUT', '/api/v1/providers/nonexistent-id', {
      displayName: 'x',
    });
    expect(res.status).toBe(404);
  });

  test('PUT with new credentials re-encrypts the stored blob (never plaintext, never echoed)', async () => {
    const created = await createProvider();
    const res = await ctx.authed('PUT', `/api/v1/providers/${created.id}`, {
      credentials: { accessKeyId: 'AKIA-rotated', secretAccessKey: 'rotated-secret-9999' },
    });
    expect(res.status).toBe(200);
    const data = (await json<DataEnvelope<ProviderResponse>>(res)).data;
    expect(JSON.stringify(data)).not.toContain('rotated-secret-9999');
    expect('credentials' in data).toBe(false);

    const row = (await ctx.sql.get('SELECT credentials FROM user_providers WHERE id = ?', [
      created.id,
    ])) as { credentials: string };
    expect(row.credentials, 'credentials column present').toBeTruthy();
    expect(row.credentials).not.toContain('rotated-secret-9999');
  });

  test('PUT against an AUTH-domain provider → 400 (managed via /auth only)', async () => {
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
       VALUES ('auth-prov', ?, 'auth', 'google', 'My Login', '', 'active')`,
      [ctx.user.id]
    );
    const res = await ctx.authed('PUT', '/api/v1/providers/auth-prov', { displayName: 'hijack' });
    expect(res.status).toBe(400);
  });
});

describe('DELETE /api/v1/providers/:id', () => {
  test('deletes an owned provider (204) and it disappears from the list', async () => {
    const created = await createProvider();
    const del = await ctx.authed('DELETE', `/api/v1/providers/${created.id}`);
    expect(del.status).toBe(204);
    const list = await json<DataEnvelope<ProviderResponse[]>>(
      await ctx.authed('GET', '/api/v1/providers')
    );
    expect(list.data).toEqual([]);
  });

  test("404s deleting another user's provider", async () => {
    const created = await createProvider();
    const other = await createTestApp();
    const res = await other.authed('DELETE', `/api/v1/providers/${created.id}`);
    expect(res.status).toBe(404);
    other.close();
  });
});

describe('POST /api/v1/providers/:id/backfill — queues the photos the provider is missing', () => {
  async function setStorage(providerCategories: Record<string, unknown>) {
    await ctx.sql.run(
      'INSERT INTO user_preferences (user_id, storage_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET storage_config = excluded.storage_config',
      [ctx.user.id, JSON.stringify({ defaults: {}, providerCategories })]
    );
  }

  async function seedPhotos(rows: [string, string, string][]): Promise<void> {
    for (const [id, userId, entityType] of rows) {
      await ctx.sql.run(
        `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
         VALUES (?, ?, ?, 'e', 'f.jpg', 'image/jpeg', 1)`,
        [id, userId, entityType]
      );
    }
  }

  async function backfill(providerId: string): Promise<{ created: number }> {
    const res = await ctx.authed('POST', `/api/v1/providers/${providerId}/backfill`);
    expect(res.status).toBe(200);
    return (await json<DataEnvelope<{ created: number }>>(res)).data;
  }

  async function refsOf(providerId: string) {
    return ctx.sql.all<{ photo_id: string; status: string; storage_ref: string }>(
      'SELECT photo_id, status, storage_ref FROM photo_refs WHERE provider_id = ? ORDER BY photo_id',
      [providerId]
    );
  }

  async function setCategories(providerId: string, categories: Record<string, boolean>) {
    await setStorage({
      [providerId]: Object.fromEntries(
        Object.entries(categories).map(([category, enabled]) => [category, { enabled }])
      ),
    });
  }

  test('a provider with no categories set up creates nothing', async () => {
    const created = await createProvider();
    await setStorage({});
    await seedPhotos([['bf-1', ctx.user.id, 'vehicle']]);
    expect(await backfill(created.id)).toEqual({ created: 0 });
    expect(await refsOf(created.id)).toEqual([]);
  });

  test('queues each own photo of an enabled category that has no ref on this provider', async () => {
    const target = await createProvider({ displayName: 'Target' });
    const other = await createProvider({ displayName: 'Other' });
    await ctx.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('u-bf-other', 'bf@test.invalid', 'Other')`
    );
    await seedPhotos([
      ['bf-1', ctx.user.id, 'vehicle'],
      ['bf-2', ctx.user.id, 'vehicle'],
      ['bf-3', ctx.user.id, 'vehicle'],
      ['bf-4', ctx.user.id, 'expense'],
      ['bf-5', ctx.user.id, 'insurance_claim'],
      ['bf-6', 'u-bf-other', 'vehicle'],
    ]);
    await ctx.sql.run(
      `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
       VALUES ('ref-bf-2', 'bf-2', ?, 'stored-2', 'active'), ('ref-bf-3', 'bf-3', ?, 'stored-3', 'active')`,
      [target.id, other.id]
    );
    await setCategories(target.id, {
      vehicle_photos: true,
      expense_receipts: false,
      insurance_docs: true,
    });

    expect(await backfill(target.id)).toEqual({ created: 3 });
    expect(await refsOf(target.id)).toEqual([
      { photo_id: 'bf-1', status: 'pending', storage_ref: '' },
      { photo_id: 'bf-2', status: 'active', storage_ref: 'stored-2' },
      { photo_id: 'bf-3', status: 'pending', storage_ref: '' },
      { photo_id: 'bf-5', status: 'pending', storage_ref: '' },
    ]);
    expect(await refsOf(other.id)).toEqual([
      { photo_id: 'bf-3', status: 'active', storage_ref: 'stored-3' },
    ]);

    expect(await backfill(target.id)).toEqual({ created: 0 });
    expect(await refsOf(target.id)).toHaveLength(4);
  });

  async function rejectingRefInsertsWhen(condition: string, send: () => Promise<Response>) {
    if (ON_POSTGRES) {
      await ctx.sql.run(
        `CREATE FUNCTION reject_ref() RETURNS trigger AS $$ BEGIN IF ${condition} THEN RAISE EXCEPTION 'rejected'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`
      );
      await ctx.sql.run(
        'CREATE TRIGGER reject_ref BEFORE INSERT ON photo_refs FOR EACH ROW EXECUTE FUNCTION reject_ref()'
      );
    } else {
      await ctx.sql.run(
        `CREATE TRIGGER reject_ref BEFORE INSERT ON photo_refs WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'rejected'); END`
      );
    }
    return send().finally(async () => {
      if (ON_POSTGRES) {
        await ctx.sql.run('DROP TRIGGER reject_ref ON photo_refs');
        await ctx.sql.run('DROP FUNCTION reject_ref()');
      } else {
        await ctx.sql.run('DROP TRIGGER reject_ref');
      }
    });
  }

  test('a ref that fails to insert rolls back every ref the backfill queued', async () => {
    const target = await createProvider();
    await seedPhotos([
      ['bf-policy', ctx.user.id, 'insurance_policy'],
      ['bf-claim', ctx.user.id, 'insurance_claim'],
    ]);
    await setCategories(target.id, { insurance_docs: true });

    const res = await rejectingRefInsertsWhen("NEW.photo_id = 'bf-claim'", () =>
      ctx.authed('POST', `/api/v1/providers/${target.id}/backfill`)
    );
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await refsOf(target.id)).toEqual([]);

    expect(await backfill(target.id)).toEqual({ created: 2 });
    expect((await refsOf(target.id)).map((ref) => ref.photo_id)).toEqual(['bf-claim', 'bf-policy']);
  });

  test('a failing insert in a later category rolls back the refs an earlier category queued', async () => {
    const target = await createProvider();
    await seedPhotos([
      ['bf-car', ctx.user.id, 'vehicle'],
      ['bf-policy', ctx.user.id, 'insurance_policy'],
    ]);
    await setCategories(target.id, { vehicle_photos: true, insurance_docs: true });

    const res = await rejectingRefInsertsWhen(
      `NEW.provider_id = '${target.id}' AND EXISTS (SELECT 1 FROM photo_refs WHERE provider_id = NEW.provider_id)`,
      () => ctx.authed('POST', `/api/v1/providers/${target.id}/backfill`)
    );
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await refsOf(target.id)).toEqual([]);

    expect(await backfill(target.id)).toEqual({ created: 2 });
    expect((await refsOf(target.id)).map((ref) => ref.photo_id)).toEqual(['bf-car', 'bf-policy']);
  });
});

describe('GET /api/v1/providers/:id/sync-status — owned read + tenant isolation', () => {
  const SYNC_CATEGORIES = [
    'vehicle_photos',
    'expense_receipts',
    'insurance_docs',
    'odometer_readings',
  ].sort();

  test('owned provider → 200 with the per-category {total,synced,failed} shape', async () => {
    const created = await createProvider();
    const res = await ctx.authed('GET', `/api/v1/providers/${created.id}/sync-status`);
    expect(res.status).toBe(200);
    const data = (await json<DataEnvelope<Record<string, Record<string, number>>>>(res)).data;
    expect(Object.keys(data).sort()).toEqual(SYNC_CATEGORIES);
    for (const cat of SYNC_CATEGORIES) {
      expect(Object.keys(data[cat]).sort()).toEqual(['failed', 'synced', 'total']);
      expect(data[cat].synced).toBe(0);
      expect(data[cat].failed).toBe(0);
      expect(typeof data[cat].total).toBe('number');
    }
  });

  test('counts each category from the user’s photos and this provider’s refs', async () => {
    const created = await createProvider();
    await ctx.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('u-other-778', 'o778@test.invalid', 'Other')`
    );
    const photoRows: [string, string, string][] = [
      ['p1', ctx.user.id, 'vehicle'],
      ['p2', ctx.user.id, 'vehicle'],
      ['p3', ctx.user.id, 'expense'],
      ['p4', ctx.user.id, 'insurance_policy'],
      ['p5', 'u-other-778', 'vehicle'],
    ];
    for (const [id, userId, entityType] of photoRows) {
      await ctx.sql.run(
        `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
         VALUES (?, ?, ?, 'e', 'f.jpg', 'image/jpeg', 1)`,
        [id, userId, entityType]
      );
    }
    const refRows: [string, string][] = [
      ['p1', 'active'],
      ['p2', 'failed'],
      ['p3', 'pending'],
      ['p4', 'active'],
    ];
    for (const [photoId, status] of refRows) {
      await ctx.sql.run(
        `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
         VALUES (?, ?, ?, '', ?)`,
        [`ref-${photoId}`, photoId, created.id, status]
      );
    }
    const second = await createProvider({ displayName: 'Second' });
    await ctx.sql.run(
      `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
       VALUES ('ref-p3-second', 'p3', ?, 'stored', 'active'), ('ref-p1-second', 'p1', ?, '', 'failed')`,
      [second.id, second.id]
    );

    const { result: res, statements } = await countStatements(() =>
      ctx.authed('GET', `/api/v1/providers/${created.id}/sync-status`)
    );
    expect(statements).toBeGreaterThan(0);
    expect(res.status).toBe(200);
    expect(statements).toBeLessThanOrEqual(SYNC_STATUS_MAX_STATEMENTS);
    const data = (await json<DataEnvelope<Record<string, Record<string, number>>>>(res)).data;
    expect(data).toEqual({
      vehicle_photos: { total: 2, synced: 1, failed: 1 },
      expense_receipts: { total: 1, synced: 0, failed: 0 },
      insurance_docs: { total: 1, synced: 1, failed: 0 },
      odometer_readings: { total: 0, synced: 0, failed: 0 },
    });
  });

  test("404s another user's provider id (the ownership chokepoint — no sync-status leak)", async () => {
    const created = await createProvider();
    const other = await createTestApp();
    const res = await other.authed('GET', `/api/v1/providers/${created.id}/sync-status`);
    expect(res.status).toBe(404);
    other.close();
  });

  test('404s a non-existent provider id', async () => {
    const res = await ctx.authed('GET', '/api/v1/providers/nonexistent-id/sync-status');
    expect(res.status).toBe(404);
  });

  test('rejects an unauthenticated sync-status read (401)', async () => {
    const created = await createProvider();
    const res = await ctx.anon('GET', `/api/v1/providers/${created.id}/sync-status`);
    expect(res.status).toBe(401);
  });
});

describe('provider PUT/DELETE writes are tenant-scoped (foreign row survives)', () => {
  async function seedForeignProvider(id: string): Promise<void> {
    await ctx.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('u-foreign-63', 'f63@test.invalid', 'Foreign 63')`
    );
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
       VALUES (?, 'u-foreign-63', 'storage', 's3', 'Foreign Provider', 'enc-blob', 'active')`,
      [id]
    );
  }

  async function providerExists(id: string): Promise<boolean> {
    const rows = await ctx.sql.all('SELECT id FROM user_providers WHERE id = ?', [id]);
    return rows.length === 1;
  }

  test('our DELETE of a foreign provider id 404s AND the foreign row SURVIVES', async () => {
    await seedForeignProvider('prov-foreign-del');
    const res = await ctx.authed('DELETE', '/api/v1/providers/prov-foreign-del');
    expect(res.status).toBe(404);
    expect(await providerExists('prov-foreign-del')).toBe(true);
  });

  test('our PUT of a foreign provider id 404s AND the foreign row is UNCHANGED', async () => {
    await seedForeignProvider('prov-foreign-put');
    const res = await ctx.authed('PUT', '/api/v1/providers/prov-foreign-put', {
      displayName: 'hijacked',
    });
    expect(res.status).toBe(404);
    const row = (await ctx.sql.get('SELECT display_name FROM user_providers WHERE id = ?', [
      'prov-foreign-put',
    ])) as { display_name: string } | undefined;
    expect(row?.display_name).toBe('Foreign Provider');
  });

  test('our OWN provider still deletes (204) — the tenant scope is not over-broad', async () => {
    const created = await createProvider();
    const del = await ctx.authed('DELETE', `/api/v1/providers/${created.id}`);
    expect(del.status).toBe(204);
    expect(await providerExists(created.id)).toBe(false);
  });
});
