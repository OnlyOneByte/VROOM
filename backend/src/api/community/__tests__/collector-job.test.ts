import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { auditEvents, communityCollector, users } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { usePrivateProviderEndpoints } from '../../../test-helpers/outbound';
import { outboundResolver } from '../../../utils/outbound-url';
import { serverFeatures } from '../../admin/server-features';
import { COMMUNITY_SCHEMA_VERSION } from '../aggregator';
import {
  globalStats,
  outboundCollectorTransport,
  reconcileCollector,
  registerBackoffMs,
  syncWithCollector,
  useCollectorTransportForTests,
} from '../collector';
import { exportCollectorKey, generateCollectorKey } from '../collector-protocol';
import { FakeCollector } from './fake-collector';

const DAY = 86_400_000;
const ORIGIN = 'https://stats.example.org';
const KEY_ID_WITH_NO_SOLVE_BELOW_30M = 'pow-7';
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

  test('with nothing published yet, sends an empty list and waits a week', async () => {
    await share();
    await syncWithCollector();
    expect(await syncWithCollector()).toBe('nothing_to_share');
    expect(collector.callsTo('/v1/submission').map((call) => call.body)).toEqual([
      expect.objectContaining({ buckets: [] }),
    ]);
    const next = (await repos().communityCollector.state())?.nextUploadAt?.getTime() ?? 0;
    expect(next - Date.now()).toBeGreaterThan(7 * DAY - 60_000);
  });

  test('once nothing is left to share, the next upload replaces the old one with an empty list', async () => {
    await publish('efficiency|honda-civic|2019|gas', 'km_per_l', 30, 14.2);
    await share();
    await syncWithCollector();
    expect(await syncWithCollector()).toBe('shared');
    await ctx.sql.run('DELETE FROM community_stats');
    expect(await syncWithCollector(new Date(Date.now() + 9 * DAY))).toBe('nothing_to_share');
    const keyId = (await repos().communityCollector.state())?.keyId ?? '';
    expect(collector.submissions.get(keyId)).toEqual(expect.objectContaining({ buckets: [] }));
  });

  test("leaves out groups below this server's published minimum", async () => {
    const settings = CONFIG.communityStats as { minGroup: number };
    const minGroup = settings.minGroup;
    try {
      settings.minGroup = 30;
      await publish('efficiency|honda-civic|2019|gas', 'km_per_l', 20, 14.2);
      await publish('efficiency|honda-fit|2019|gas', 'km_per_l', 30, 15);
      await share();
      await syncWithCollector();
      expect(await syncWithCollector()).toBe('shared');
      const [submission] = [...collector.submissions.values()] as { buckets: { k: string }[] }[];
      expect(submission?.buckets.map((bucket) => bucket.k)).toEqual([
        'efficiency|honda-fit|2019|gas',
      ]);
    } finally {
      settings.minGroup = minGroup;
    }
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

  test('a not-found answer that is not about the key keeps the key and tries later', async () => {
    await publish('efficiency|honda-civic|2019|gas', 'km_per_l', 30, 14.2);
    await share();
    await syncWithCollector();
    const keyId = (await repos().communityCollector.state())?.keyId;
    collector.submitAnswer = 404;
    collector.submitError = 'not_found';
    expect(await syncWithCollector()).toBe('refused');
    const state = await repos().communityCollector.state();
    expect(state?.keyId).toBe(keyId);
    expect(state?.registeredAt).not.toBeNull();
    expect((state?.nextUploadAt?.getTime() ?? 0) - Date.now()).toBeGreaterThan(5 * 3_600_000);
    expect(collector.callsTo('/v1/register')).toHaveLength(1);
  });

  test('a replayed request keeps the key, moves the counter on and tries later', async () => {
    await publish('efficiency|honda-civic|2019|gas', 'km_per_l', 30, 14.2);
    await share();
    await syncWithCollector();
    const before = await repos().communityCollector.state();
    collector.submitAnswer = 409;
    collector.submitError = 'replayed';
    expect(await syncWithCollector()).toBe('replayed');
    const state = await repos().communityCollector.state();
    expect(state?.keyId).toBe(before?.keyId);
    expect(state?.registeredAt).not.toBeNull();
    expect(state?.lastCreated ?? 0).toBeGreaterThan((before?.lastCreated ?? 0) + 1);
    expect((state?.nextUploadAt?.getTime() ?? 0) - Date.now()).toBeGreaterThan(5 * 3_600_000);
    expect(collector.callsTo('/v1/register')).toHaveLength(1);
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

  test('an unreachable collector is asked again on later checks until it lets go', async () => {
    const keyId = await joined();
    useCollectorTransportForTests(async () => {
      throw new TypeError('connect failed');
    });
    await change({ communityCollector: false });
    await settled();
    expect(await repos().communityCollector.state()).toBeNull();
    expect(await globalStats()).toBeNull();
    const pending = await repos().communityCollector.leaving();
    expect(pending.map((row) => [row.url, row.keyId])).toEqual([[ORIGIN, keyId]]);

    await syncWithCollector();
    expect(await repos().communityCollector.leaving()).toHaveLength(1);

    useCollectorTransportForTests(collector.transport);
    collector.deleteAnswer = 500;
    await syncWithCollector();
    expect(await repos().communityCollector.leaving()).toHaveLength(1);

    collector.deleteAnswer = null;
    expect(await syncWithCollector()).toBeNull();
    expect(collector.keys.has(keyId)).toBe(false);
    expect(await repos().communityCollector.leaving()).toHaveLength(0);
  });

  test('a pending leave keeps its own counter, so a retry is not a replay', async () => {
    const keyId = await joined();
    collector.deleteAnswer = 503;
    await change({ communityCollector: false });
    await settled();
    collector.deleteAnswer = null;
    await syncWithCollector();
    const deletes = collector.callsTo('/v1/instance');
    expect(deletes.map((call) => call.keyId)).toEqual([keyId, keyId]);
    expect(collector.keys.has(keyId)).toBe(false);
  });

  test('a collector that no longer knows the key counts as left', async () => {
    const keyId = await joined();
    collector.keys.delete(keyId);
    await change({ communityCollector: false });
    await settled();
    expect(await repos().communityCollector.leaving()).toHaveLength(0);
  });

  test('a collector that was never joined is simply forgotten', async () => {
    collector.powBits = 25;
    await share();
    await syncWithCollector();
    await change({ communityCollector: false });
    await settled();
    expect(collector.callsTo('/v1/instance')).toHaveLength(0);
    expect(await repos().communityCollector.state()).toBeNull();
    expect(await repos().communityCollector.leaving()).toHaveLength(0);
  });
});

describe('the proof of work', () => {
  const timing = CONFIG.communityStats.collector as { registerTimeoutMs: number };
  const timeout = timing.registerTimeoutMs;
  afterEach(() => {
    timing.registerTimeoutMs = timeout;
  });

  test('a challenge above the cap is not attempted, and each refusal waits longer', async () => {
    collector.powBits = 25;
    await share();
    expect(await syncWithCollector()).toBe('refused');
    let state = await repos().communityCollector.state();
    const first = (state?.nextUploadAt?.getTime() ?? 0) - Date.now();
    expect(first).toBeGreaterThan(registerBackoffMs(1) - 60_000);
    expect(await syncWithCollector(new Date(Date.now() + DAY))).toBe('refused');
    state = await repos().communityCollector.state();
    expect(state?.registerFailures).toBe(2);
    expect(collector.callsTo('/v1/register')).toHaveLength(0);
    expect(registerBackoffMs(2)).toBe(2 * registerBackoffMs(1));
    expect(registerBackoffMs(30)).toBe(3 * DAY);
  });

  test('a solve that runs out of time backs off instead of retrying within the hour', async () => {
    collector.powBits = 24;
    timing.registerTimeoutMs = 1;
    await share();
    expect(await syncWithCollector()).toBe('pow_timeout');
    const state = await repos().communityCollector.state();
    expect(state?.registerFailures).toBe(1);
    expect((state?.nextUploadAt?.getTime() ?? 0) - Date.now()).toBeGreaterThan(5 * 3_600_000);
    expect(collector.callsTo('/v1/register')).toHaveLength(0);
  });

  async function solveSlowly(hold: Promise<void> = Promise.resolve()) {
    collector.powBits = 24;
    await share();
    const key = exportCollectorKey(generateCollectorKey());
    await repos().communityCollector.start(ORIGIN, null, KEY_ID_WITH_NO_SOLVE_BELOW_30M, key);
    let asked = () => {};
    const challengeAsked = new Promise<void>((resolve) => {
      asked = resolve;
    });
    useCollectorTransportForTests(async (url, init) => {
      if (new URL(url).pathname === '/v1/challenge') {
        asked();
        await hold;
      }
      return collector.transport(url, init);
    });
    return { running: syncWithCollector(), challengeAsked };
  }

  async function expectStopped(running: Promise<unknown>, started: number) {
    await settled();
    expect(await running).toBe('stopped');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(collector.callsTo('/v1/register')).toHaveLength(0);
    expect(await repos().communityCollector.state()).toBeNull();
  }

  test('turning sharing off stops a solve in progress at once', async () => {
    const started = Date.now();
    const { running, challengeAsked } = await solveSlowly();
    await challengeAsked;
    expect((await change({ communityCollector: false })).status).toBe(200);
    await expectStopped(running, started);
  });

  test('turning sharing off while the challenge is on its way stops the solve before it starts', async () => {
    const started = Date.now();
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { running, challengeAsked } = await solveSlowly(hold);
    await challengeAsked;
    expect((await change({ communityCollector: false })).status).toBe(200);
    release();
    await expectStopped(running, started);
  });
});

describe('who may point the server at a private collector', () => {
  const config = CONFIG as { adminEmails: string[] };
  const adminEmails = config.adminEmails;
  const lookup = outboundResolver.lookup;
  usePrivateProviderEndpoints({ block: false, allow: '', lockedBy: null });

  beforeEach(async () => {
    config.adminEmails = ['someone@example.com'];
    outboundResolver.lookup = async () => ['10.0.0.9'];
    const saved = await ctx.authed('PUT', '/api/v1/admin/server-settings/private-network', {
      entries: ['stats.lan'],
    });
    expect(saved.status).toBe(200);
  });

  afterEach(() => {
    config.adminEmails = adminEmails;
    outboundResolver.lookup = lookup;
  });

  async function settingsWriter() {
    const role = await ctx.authed('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Settings writer',
      permissions: ['server.settings.read', 'server.settings.write'],
    });
    const roleId = ((await role.json()) as { data: { id: string } }).data.id;
    const writer = await createInvitee(ctx, 'collector-writer');
    await ctx.authed('POST', '/api/v1/role-assignments', { userId: writer.id, roleId });
    return writer;
  }

  test('someone without private network access cannot save an allowlisted private host', async () => {
    const writer = await settingsWriter();
    const res = await writer.request('PUT', '/api/v1/admin/server-settings', {
      communityCollectorUrl: 'https://stats.lan',
    });
    expect(res.status).toBe(400);
    expect(serverFeatures().communityCollector.url).toBeNull();
  });

  test('an admin can, and the server sends with that admin as the owner', async () => {
    await share('https://stats.lan');
    const lan = new FakeCollector('https://stats.lan');
    useCollectorTransportForTests(lan.transport);
    await syncWithCollector();
    expect(lan.callsTo('/v1/register')).toHaveLength(1);
    expect(new Set(lan.calls.map((call) => call.owner))).toEqual(new Set([ctx.user.id]));
  });

  test('sending applies the owner rule too, and refuses a host the owner may not reach', async () => {
    const writer = await settingsWriter();
    const init = {
      method: 'GET',
      headers: {},
      signal: AbortSignal.timeout(1000),
    };
    for (const owner of [writer.id, null]) {
      await expect(
        outboundCollectorTransport('https://stats.lan/v1/challenge', { ...init, owner })
      ).rejects.toThrow(/private network|public host/);
    }
  });
});

const statsFile = (mean: number, generatedAt = new Date().toISOString()) =>
  JSON.stringify({
    v: 1,
    schemaVersion: COMMUNITY_SCHEMA_VERSION,
    generatedAt,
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

  test('stops being shown once it is a few days old', async () => {
    collector.statsBody = statsFile(15.1, new Date(Date.now() - 2 * DAY).toISOString());
    await share();
    await syncWithCollector();
    expect(await globalStats()).not.toBeNull();
    expect(await globalStats(new Date(Date.now() + 2 * DAY))).toBeNull();
  });

  test('is not shown while it claims to come from the future', async () => {
    collector.statsBody = statsFile(15.1, new Date(Date.now() + DAY).toISOString());
    await share();
    await syncWithCollector();
    expect(await globalStats()).toBeNull();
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

describe('pending leaves', () => {
  async function queueLeaves(count: number, queuedAt: Date): Promise<string[]> {
    const keyIds: string[] = [];
    for (let index = 0; index < count; index++) {
      const key = generateCollectorKey();
      collector.keys.set(key.keyId, 0);
      keyIds.push(key.keyId);
      await appContext()
        .asyncDb.insert(communityCollector)
        .values({
          id: 2 + index,
          url: ORIGIN,
          keyId: key.keyId,
          privateKey: exportCollectorKey(key),
          registeredAt: queuedAt,
          queuedAt,
          lastAttemptAt: queuedAt,
        });
    }
    return keyIds;
  }

  const deletedKeys = () => collector.callsTo('/v1/instance').map((call) => call.keyId);

  test('are each tried in turn, least recently tried first', async () => {
    const keyIds = await queueLeaves(21, new Date(Date.now() - DAY));
    collector.deleteAnswer = 503;
    await syncWithCollector();
    expect(deletedKeys()).toEqual(keyIds.slice(0, 20));
    await syncWithCollector(new Date(Date.now() + 3_600_000));
    expect(deletedKeys().slice(20, 22)).toEqual([keyIds[20], keyIds[0]]);
    expect(await repos().communityCollector.leaving()).toHaveLength(20);
  });

  test("are dropped once older than the collector's 8 week retention", async () => {
    await queueLeaves(1, new Date(Date.now() - 57 * DAY));
    collector.deleteAnswer = 503;
    await syncWithCollector();
    expect(deletedKeys()).toEqual([]);
    expect(await repos().communityCollector.leaving()).toHaveLength(0);
  });

  test('a recent one is still tried', async () => {
    const [recent] = await queueLeaves(1, new Date(Date.now() - 55 * DAY));
    await syncWithCollector();
    expect(deletedKeys()).toEqual([recent]);
    expect(await repos().communityCollector.leaving()).toHaveLength(0);
  });
});

describe('when the person who set the address is deleted', () => {
  async function adminInvitee() {
    const admin = await createInvitee(ctx, 'collector-admin');
    await assignServerRole(appContext().asyncDb, admin.id, 'admin');
    const res = await admin.request('PUT', '/api/v1/admin/server-settings', {
      communityCollectorUrl: ORIGIN,
      communityCollector: true,
    });
    expect(res.status).toBe(200);
    return admin;
  }

  const removeUser = (id: string) => appContext().asyncDb.delete(users).where(eq(users.id, id));

  test('requests already joined fall back to the no-owner rule', async () => {
    const admin = await adminInvitee();
    await syncWithCollector();
    expect(collector.calls.at(-1)?.owner).toBe(admin.id);
    await removeUser(admin.id);
    expect((await repos().communityCollector.state())?.addedBy).toBeNull();
    await syncWithCollector();
    expect(collector.calls.at(-1)?.owner).toBeNull();
  });

  test('a collector joined afterwards uses the no-owner rule from the start', async () => {
    const admin = await adminInvitee();
    await removeUser(admin.id);
    await syncWithCollector();
    expect(collector.calls.length).toBeGreaterThan(0);
    expect(collector.calls.every((call) => call.owner === null)).toBe(true);
  });
});
