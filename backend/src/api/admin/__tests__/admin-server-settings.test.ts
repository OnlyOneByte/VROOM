import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { assignServerRole } from '../../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';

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
    expect(states.DEMO_MODE).toMatch(/^(on|off)$/);
    for (const row of rows) expect(['set', 'not_set', 'on', 'off']).toContain(row.state);
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain('invite');
    expect(Object.keys(JSON.parse(raw).data)).toEqual(['environment']);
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
