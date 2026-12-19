import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { auditEvents, serverSettings, users } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { DEMO_USER_ID, isDemoAvailable, prepareDemoGarage } from '../../auth/demo';
import {
  demoGarageEnabled,
  forgetServerFeaturesForTests,
  loadServerFeatures,
} from '../server-features';

let ctx: TestApp;

const encryption = CONFIG.encryption as { providerKey?: string; providerKeys?: string };
const signup = CONFIG.signup as { mode?: string };
const was = { key: encryption.providerKey, keys: encryption.providerKeys, mode: signup.mode };

beforeEach(async () => {
  ctx = await createTestApp();
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  encryption.providerKey = was.key;
  encryption.providerKeys = was.keys;
  signup.mode = was.mode;
  return ctx.close();
});

type EnvRow = { name: string; state: string };

async function environment(): Promise<{ rows: EnvRow[]; raw: string }> {
  const res = await ctx.authed('GET', '/api/v1/admin/server-settings');
  expect(res.status).toBe(200);
  const raw = await res.text();
  return { rows: (JSON.parse(raw) as { data: { environment: EnvRow[] } }).data.environment, raw };
}

describe('server settings set by the environment', () => {
  test('says whether each one is set or on, never what it is set to', async () => {
    const secret = 'a'.repeat(64);
    encryption.providerKey = secret;
    encryption.providerKeys = undefined;
    signup.mode = 'invite';
    const { rows, raw } = await environment();
    const states = Object.fromEntries(rows.map((row) => [row.name, row.state]));
    expect(states.PROVIDER_ENCRYPTION_KEY).toBe('set');
    expect(states.SIGNUP_MODE).toBe('set');
    expect(states.DEMO_MODE).toBe('not_set');
    for (const row of rows) expect(['set', 'not_set', 'on', 'off']).toContain(row.state);
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain('invite');
    expect(Object.keys(JSON.parse(raw).data).sort()).toEqual([
      'ai',
      'environment',
      'features',
      'privateNetwork',
    ]);
  });

  test('a key that is not set, or only blank, reads as not set', async () => {
    encryption.providerKey = '   ';
    encryption.providerKeys = '';
    signup.mode = undefined;
    const { rows } = await environment();
    const states = Object.fromEntries(rows.map((row) => [row.name, row.state]));
    expect(states.PROVIDER_ENCRYPTION_KEY).toBe('not_set');
    expect(states.SIGNUP_MODE).toBe('not_set');
  });

  test('a key list on its own counts as an encryption key', async () => {
    encryption.providerKey = undefined;
    encryption.providerKeys = `k2=${'b'.repeat(64)}`;
    const { rows, raw } = await environment();
    expect(rows.find((row) => row.name === 'PROVIDER_ENCRYPTION_KEY')?.state).toBe('set');
    expect(raw).not.toContain('b'.repeat(64));
  });

  test('rate limiting reads as in effect unless it is switched off', async () => {
    const config = CONFIG as { disableRateLimit: boolean };
    const before = config.disableRateLimit;
    try {
      config.disableRateLimit = false;
      let { rows } = await environment();
      expect(rows.find((row) => row.name === 'DISABLE_RATE_LIMIT')?.state).toBe('on');
      config.disableRateLimit = true;
      ({ rows } = await environment());
      expect(rows.find((row) => row.name === 'DISABLE_RATE_LIMIT')?.state).toBe('off');
    } finally {
      config.disableRateLimit = before;
    }
  });

  test('is only for those who may see server settings', async () => {
    const member = await createInvitee(ctx, 'settings-plain');
    expect((await member.request('GET', '/api/v1/admin/server-settings')).status).toBe(403);
    expect((await ctx.anon('GET', '/api/v1/admin/server-settings')).status).toBe(401);
  });
});

type Features = {
  communityStats: { mode: string; locked: boolean };
  demoGarage: { enabled: boolean; locked: boolean };
};

const demo = CONFIG.demo as { enabled: boolean; locked: boolean };
const community = CONFIG.communityStats as { mode: string; modeLocked: boolean };

async function change(body: unknown) {
  return ctx.authed('PUT', '/api/v1/admin/server-settings', body);
}

async function featuresOf(res: Response): Promise<Features> {
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { features: Features } }).data.features;
}

async function auditRows() {
  return appContext()
    .asyncDb.select({ details: auditEvents.details })
    .from(auditEvents)
    .where(eq(auditEvents.action, 'server.features_changed'));
}

async function until(check: () => Promise<boolean> | boolean) {
  for (let i = 0; i < 200 && !(await check()); i++) await Bun.sleep(25);
  expect(await check()).toBe(true);
}

const demoAccount = async () =>
  (
    await appContext()
      .asyncDb.select({ id: users.id })
      .from(users)
      .where(eq(users.id, DEMO_USER_ID))
  ).length;

describe('changing server features', () => {
  const before = {
    demo: { enabled: demo.enabled, locked: demo.locked },
    community: { mode: community.mode, modeLocked: community.modeLocked },
  };
  afterEach(() => {
    Object.assign(demo, before.demo);
    Object.assign(community, before.community);
  });

  test('turning the demo garage on builds it, is recorded, and survives a restart', async () => {
    demo.enabled = false;
    demo.locked = false;
    const features = await featuresOf(await change({ demoGarage: true }));
    expect(features.demoGarage).toEqual({ enabled: true, locked: false });
    await until(() => isDemoAvailable());
    expect(await demoAccount()).toBe(1);

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    const details = rows[0]?.details;
    expect(typeof details === 'string' ? JSON.parse(details) : details).toEqual({
      demoGarage: true,
    });

    forgetServerFeaturesForTests();
    expect(demoGarageEnabled()).toBe(false);
    await loadServerFeatures(appContext().asyncDb);
    expect(demoGarageEnabled()).toBe(true);

    await featuresOf(await change({ demoGarage: false }));
    await until(async () => (await demoAccount()) === 0);
    expect(isDemoAvailable()).toBe(false);
  });

  test('switching the demo garage quickly ends in the state last chosen', async () => {
    demo.enabled = false;
    demo.locked = false;
    for (const demoGarage of [true, false, true, false]) {
      await featuresOf(await change({ demoGarage }));
    }
    await prepareDemoGarage();
    expect(await demoAccount()).toBe(0);
    expect(isDemoAvailable()).toBe(false);
    await featuresOf(await change({ demoGarage: true }));
    await prepareDemoGarage();
    expect(await demoAccount()).toBe(1);
    expect(isDemoAvailable()).toBe(true);
  });

  test('turning community stats off stops serving comparisons to members', async () => {
    community.modeLocked = false;
    community.mode = 'local';
    const features = await featuresOf(await change({ communityStats: 'off' }));
    expect(features.communityStats).toEqual({ mode: 'off', locked: false });
    const settings = await ctx.authed('GET', '/api/v1/settings');
    expect(
      ((await settings.json()) as { data: { communityStatsMode: string } }).data
    ).toMatchObject({ communityStatsMode: 'off' });
    expect(await auditRows()).toHaveLength(1);
  });

  test('saving a feature leaves the other server settings as they were', async () => {
    community.modeLocked = false;
    community.mode = 'local';
    await appContext()
      .asyncDb.insert(serverSettings)
      .values({ id: 1, signupMode: 'invite', demoGarage: false })
      .onConflictDoUpdate({
        target: serverSettings.id,
        set: { signupMode: 'invite', demoGarage: false },
      });
    await featuresOf(await change({ communityStats: 'off' }));
    const [row] = await appContext()
      .asyncDb.select({
        signupMode: serverSettings.signupMode,
        demoGarage: serverSettings.demoGarage,
        communityStatsMode: serverSettings.communityStatsMode,
        updatedBy: serverSettings.updatedBy,
      })
      .from(serverSettings);
    expect(row).toEqual({
      signupMode: 'invite',
      demoGarage: false,
      communityStatsMode: 'off',
      updatedBy: ctx.user.id,
    });
  });

  test('a value that is already in effect changes and records nothing', async () => {
    demo.locked = false;
    demo.enabled = false;
    await featuresOf(await change({ demoGarage: false }));
    expect(await auditRows()).toHaveLength(0);
  });

  test('a setting the environment sets is locked', async () => {
    demo.locked = true;
    demo.enabled = false;
    const res = await change({ demoGarage: true });
    expect(res.status).toBe(409);
    expect(await auditRows()).toHaveLength(0);
    const features = await featuresOf(await ctx.authed('GET', '/api/v1/admin/server-settings'));
    expect(features.demoGarage).toEqual({ enabled: false, locked: true });
  });

  test('an empty or unknown change is refused', async () => {
    for (const body of [{}, { demoGarage: 'yes' }, { communityStats: 'global' }, { other: 1 }]) {
      expect((await change(body)).status).toBe(400);
    }
  });

  test('only those who may change server settings can', async () => {
    const reader = await createInvitee(ctx, 'settings-reader');
    const created = await ctx.authed('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Settings reader',
      permissions: ['server.settings.read'],
    });
    const role = ((await created.json()) as { data: { id: string } }).data;
    await ctx.authed('POST', '/api/v1/role-assignments', { userId: reader.id, roleId: role.id });
    expect((await reader.request('GET', '/api/v1/admin/server-settings')).status).toBe(200);
    expect(
      (await reader.request('PUT', '/api/v1/admin/server-settings', { demoGarage: true })).status
    ).toBe(403);
    const member = await createInvitee(ctx, 'settings-member');
    expect(
      (await member.request('PUT', '/api/v1/admin/server-settings', { demoGarage: true })).status
    ).toBe(403);
    expect(await auditRows()).toHaveLength(0);
  });

  test('the sign-up rows show only to those who manage sign-up', async () => {
    const reader = await createInvitee(ctx, 'settings-reader-signup');
    const created = await ctx.authed('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Settings reader',
      permissions: ['server.settings.read'],
    });
    const role = ((await created.json()) as { data: { id: string } }).data;
    await ctx.authed('POST', '/api/v1/role-assignments', { userId: reader.id, roleId: role.id });
    const names = async (res: Response) =>
      ((await res.json()) as { data: { environment: { name: string }[] } }).data.environment.map(
        (row) => row.name
      );
    const asReader = await names(await reader.request('GET', '/api/v1/admin/server-settings'));
    expect(asReader).not.toContain('SIGNUP_MODE');
    expect(asReader).not.toContain('SIGNUP_ALLOWED_DOMAINS');
    expect(asReader).toContain('FRONTEND_URL');
    const asAdmin = await names(await ctx.authed('GET', '/api/v1/admin/server-settings'));
    expect(asAdmin).toContain('SIGNUP_MODE');
    expect(asAdmin).toContain('SIGNUP_ALLOWED_DOMAINS');
  });
});
