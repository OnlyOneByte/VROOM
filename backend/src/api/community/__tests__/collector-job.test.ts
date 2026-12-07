import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { auditEvents } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { COMMUNITY_SCHEMA_VERSION } from '../aggregator';
import {
  globalStats,
  reconcileCollector,
  syncWithCollector,
  useCollectorTransportForTests,
} from '../collector';
import { FakeCollector } from './fake-collector';

const DAY = 86_400_000;
const ORIGIN = 'https://stats.example.org';
const community = CONFIG.communityStats as { mode: string; modeLocked: boolean };
const before = { mode: community.mode, modeLocked: community.modeLocked };

let ctx: TestApp;
let collector: FakeCollector;

beforeEach(async () => {
  ctx = await createTestApp();
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  community.mode = 'local';
  community.modeLocked = false;
  collector = new FakeCollector();
  useCollectorTransportForTests(collector.transport);
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  useCollectorTransportForTests(null);
  Object.assign(community, before);
  return ctx.close();
});

const change = (body: unknown) => ctx.authed('PUT', '/api/v1/admin/server-settings', body);

async function share(url = ORIGIN) {
  const res = await change({ communityCollectorUrl: url, communityCollector: true });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function settled() {
  await reconcileCollector();
}

async function publish(bucketKey: string, unit: string, n: number, mean: number) {
  await ctx.sql.run(
    `INSERT INTO community_stats (id, scope, metric, bucket_key, unit, n_published, mean, computed_at, schema_version)
     VALUES (?, 'local', ?, ?, ?, ?, ?, ?, ?)`,
    [
      `row-${bucketKey}`,
      bucketKey.split('|')[0],
      bucketKey,
      unit,
      n,
      mean,
      Math.floor(Date.now() / 1000),
      COMMUNITY_SCHEMA_VERSION,
    ]
  );
}

async function optIn() {
  const res = await ctx.authed('PUT', '/api/v1/settings', { communityStatsOptIn: true });
  expect(res.status).toBe(200);
}

describe('the collector setting', () => {
  test('is off with no address until an admin sets both', async () => {
    const res = await ctx.authed('GET', '/api/v1/admin/server-settings');
    const body = (await res.json()) as {
      data: { features: { communityCollector: { enabled: boolean; url: string | null } } };
    };
    expect(body.data.features.communityCollector).toEqual({ enabled: false, url: null });
    expect(await syncWithCollector()).toBeNull();
    expect(collector.calls).toHaveLength(0);
  });

  test('needs an address and community stats before it turns on', async () => {
    expect((await change({ communityCollector: true })).status).toBe(400);
    expect(
      (
        await change({
          communityStats: 'off',
          communityCollectorUrl: ORIGIN,
          communityCollector: true,
        })
      ).status
    ).toBe(400);
  });

  test('takes only an https address the private network rules allow', async () => {
    for (const url of [
      'http://stats.example.org',
      'https://stats.example.org/x',
      'https://169.254.169.254',
    ]) {
      expect((await change({ communityCollectorUrl: url })).status, url).toBe(400);
    }
  });

  test('is only for those who may change server settings, and is audited', async () => {
    const member = await createInvitee(ctx, 'collector-plain');
    const res = await member.request('PUT', '/api/v1/admin/server-settings', {
      communityCollector: true,
    });
    expect(res.status).toBe(403);
    await share();
    const rows = await appContext()
      .asyncDb.select({ details: auditEvents.details })
      .from(auditEvents)
      .where(eq(auditEvents.action, 'server.features_changed'));
    expect(rows.map((row) => JSON.parse(row.details ?? '{}'))).toEqual([
      { communityCollector: true, communityCollectorUrlChanged: true },
    ]);
  });
});

describe('sharing with the collector', () => {
  test('registers with a proof of work, then uploads only the published buckets', async () => {
    await optIn();
    await publish('efficiency|honda-civic|2019|gas', 'km_per_l', 30, 14.2);
    await publish('insurance|USD|us-ca|6-9', 'cents_per_year', 30, 90_000);
    await share();

    expect(await syncWithCollector()).toBe('registered');
    expect(await syncWithCollector()).toBe('shared');

    const [submission] = [...collector.submissions.values()];
    expect(submission).toEqual({
      v: 1,
      schemaVersion: COMMUNITY_SCHEMA_VERSION,
      software: CONFIG.version,
      users: '1-9',
      buckets: [{ k: 'efficiency|honda-civic|2019|gas', u: 'km_per_l', n: 30, m: 14.2 }],
    });
    const state = await repos().communityCollector.state();
    expect(state?.lastUploadStatus).toBe('shared');
    const next = state?.nextUploadAt?.getTime() ?? 0;
    expect(next - Date.now()).toBeGreaterThan(7 * DAY - 60_000);
    expect(next - Date.now()).toBeLessThan(8 * DAY + 60_000);
    expect(await syncWithCollector()).toBeNull();
    expect(collector.callsTo('/v1/submission')).toHaveLength(1);
  });

  test('with nothing published yet, sends nothing and waits a week', async () => {
    await share();
    await syncWithCollector();
    expect(await syncWithCollector()).toBe('nothing_to_share');
    expect(collector.callsTo('/v1/submission')).toHaveLength(0);
  });

  test('a collector that forgot the key gets a fresh key and a new registration', async () => {
    await publish('efficiency|honda-civic|2019|gas', 'km_per_l', 30, 14.2);
    await share();
    await syncWithCollector();
    const first = (await repos().communityCollector.state())?.keyId;
    collector.keys.clear();
    expect(await syncWithCollector()).toBe('new_key');
    expect(await syncWithCollector()).toBe('registered');
    const second = (await repos().communityCollector.state())?.keyId;
    expect(second).not.toBe(first);
    expect(await syncWithCollector()).toBe('shared');
    expect(collector.submissions.has(second ?? '')).toBe(true);
  });

  test('a busy collector is tried again later with the same key', async () => {
    await publish('efficiency|honda-civic|2019|gas', 'km_per_l', 30, 14.2);
    await share();
    await syncWithCollector();
    collector.submitAnswer = 429;
    expect(await syncWithCollector()).toBe('rate_limited');
    const state = await repos().communityCollector.state();
    expect(collector.keys.has(state?.keyId ?? '')).toBe(true);
    expect((state?.nextUploadAt?.getTime() ?? 0) - Date.now()).toBeGreaterThan(5 * 3_600_000);
  });

  test('every signed request uses a newer created value', async () => {
    await publish('efficiency|honda-civic|2019|gas', 'km_per_l', 30, 14.2);
    await share();
    await syncWithCollector();
    await syncWithCollector();
    await change({ communityCollector: false });
    await settled();
    expect(
      collector.calls.filter((call) => call.method !== 'GET').map((call) => call.path)
    ).toEqual(['/v1/register', '/v1/submission', '/v1/instance']);
  });
});

describe('leaving the collector', () => {
  async function joined() {
    await publish('efficiency|honda-civic|2019|gas', 'km_per_l', 30, 14.2);
    await share();
    await syncWithCollector();
    return (await repos().communityCollector.state())?.keyId ?? '';
  }

  test('turning sharing off deletes this server at once and forgets the key', async () => {
    const keyId = await joined();
    await change({ communityCollector: false });
    await settled();
    expect(collector.callsTo('/v1/instance')).toEqual([
      expect.objectContaining({ method: 'DELETE', keyId, origin: ORIGIN }),
    ]);
    expect(collector.keys.has(keyId)).toBe(false);
    expect(await repos().communityCollector.state()).toBeNull();
  });

  test('turning community stats off leaves the collector too', async () => {
    const keyId = await joined();
    await change({ communityStats: 'off' });
    await settled();
    expect(collector.callsTo('/v1/instance')[0]?.keyId).toBe(keyId);
    expect(await repos().communityCollector.state()).toBeNull();
  });

  test('a new address leaves the old collector and joins the new one with a new key', async () => {
    const keyId = await joined();
    const next = new FakeCollector('https://other.example.org');
    useCollectorTransportForTests((url, init) =>
      url.startsWith(ORIGIN) ? collector.transport(url, init) : next.transport(url, init)
    );
    await change({ communityCollectorUrl: 'https://other.example.org' });
    await settled();
    expect(collector.callsTo('/v1/instance')[0]?.keyId).toBe(keyId);
    expect(await syncWithCollector()).toBe('registered');
    const state = await repos().communityCollector.state();
    expect(state?.url).toBe('https://other.example.org');
    expect(state?.keyId).not.toBe(keyId);
    expect(next.keys.has(state?.keyId ?? '')).toBe(true);
  });

  test('an unreachable collector still lets this server forget it', async () => {
    await joined();
    useCollectorTransportForTests(async () => {
      throw new TypeError('connect failed');
    });
    await change({ communityCollector: false });
    await settled();
    expect(await repos().communityCollector.state()).toBeNull();
  });
});

const statsFile = (mean: number) =>
  JSON.stringify({
    v: 1,
    schemaVersion: COMMUNITY_SCHEMA_VERSION,
    generatedAt: '2026-12-07T03:00:00.000Z',
    instances: 4,
    buckets: [{ k: 'efficiency|honda-civic|2019|gas', u: 'km_per_l', m: mean, n: 340, i: 4 }],
  });

describe('the global stats file', () => {
  test('is fetched at most daily, revalidated with its ETag', async () => {
    collector.statsBody = statsFile(15.1);
    await share();
    await syncWithCollector();
    expect((await globalStats())?.buckets.get('efficiency|honda-civic|2019|gas')?.mean).toBe(15.1);
    await syncWithCollector();
    expect(collector.callsTo('/v1/stats.json')).toHaveLength(1);
    await syncWithCollector(new Date(Date.now() + DAY + 60_000));
    const fetches = collector.callsTo('/v1/stats.json');
    expect(fetches).toHaveLength(2);
    expect((await repos().communityCollector.state())?.statsEtag).toBe('"stats-1"');
  });

  test('a file that does not validate is not kept', async () => {
    collector.statsBody = '{"v":1,"buckets":"lots"}';
    await share();
    await syncWithCollector();
    expect(await globalStats()).toBeNull();
    expect((await repos().communityCollector.state())?.statsBody).toBeNull();
  });

  test('is not shown once sharing is off', async () => {
    collector.statsBody = statsFile(15.1);
    await share();
    await syncWithCollector();
    await change({ communityCollector: false });
    await settled();
    expect(await globalStats()).toBeNull();
  });
});
