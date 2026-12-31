import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { CONFIG, parseBlockPrivateEndpoints, privateListLockedBy } from '../../../config';
import { auditEvents, serverSettings } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { usePrivateProviderEndpoints } from '../../../test-helpers/outbound';
import {
  assertSafeOutboundUrl,
  privateEndpointPolicy,
  privateEndpointPolicyFor,
  storedPrivateAllowlist,
  useStoredPrivateAllowlist,
} from '../../../utils/outbound-url';
import { forgetServerFeaturesForTests, loadServerFeatures } from '../server-features';

let ctx: TestApp;

const endpoints = CONFIG as {
  privateProviderEndpoints: { block: boolean; allow: string; lockedBy?: string | null };
};

usePrivateProviderEndpoints({ block: false, allow: '', lockedBy: null });

beforeEach(async () => {
  ctx = await createTestApp();
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  endpoints.privateProviderEndpoints = { block: false, allow: '', lockedBy: null };
  return ctx.close();
});

type PrivateNetwork = {
  locked: boolean;
  lockedBy: string | null;
  narrowed: boolean;
  entries?: string[];
};

const PATH = '/api/v1/admin/server-settings/private-network';

async function save(entries: string[] | null) {
  return ctx.authed('PUT', PATH, { entries });
}

async function viewOf(res: Response): Promise<PrivateNetwork> {
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { privateNetwork: PrivateNetwork } }).data.privateNetwork;
}

async function auditDetails() {
  const rows = await appContext()
    .asyncDb.select({ details: auditEvents.details })
    .from(auditEvents)
    .where(eq(auditEvents.action, 'server.private_network_changed'));
  return rows.map((row) =>
    typeof row.details === 'string' ? JSON.parse(row.details) : row.details
  );
}

async function reaches(url: string): Promise<boolean> {
  try {
    assertSafeOutboundUrl(url, 'Endpoint', await privateEndpointPolicy());
    return true;
  } catch {
    return false;
  }
}

describe('the private network list', () => {
  test('narrows which private addresses providers may reach, is recorded, and survives a restart', async () => {
    expect(await reaches('http://10.0.0.5/')).toBe(true);
    const view = await viewOf(await save(['192.168.1.20:9000']));
    expect(view).toEqual({
      locked: false,
      lockedBy: null,
      narrowed: true,
      entries: ['192.168.1.20:9000'],
    });
    expect(await reaches('http://192.168.1.20:9000/')).toBe(true);
    expect(await reaches('http://192.168.1.20:9001/')).toBe(false);
    expect(await reaches('http://10.0.0.5/')).toBe(false);
    expect(await auditDetails()).toEqual([{ entryCount: 1, followsEnvironment: false }]);

    forgetServerFeaturesForTests();
    expect(await reaches('http://10.0.0.5/')).toBe(true);
    await loadServerFeatures(appContext().asyncDb);
    expect(await reaches('http://10.0.0.5/')).toBe(false);
    expect(await reaches('http://192.168.1.20:9000/')).toBe(true);
  });

  test('narrows what an admin may reach when admin emails are set', async () => {
    const config = CONFIG as { adminEmails: string[] };
    const before = config.adminEmails;
    try {
      config.adminEmails = ['someone@example.com'];
      await viewOf(await save(['10.1.0.0/16']));
      const policy = await privateEndpointPolicyFor(ctx.user.id);
      expect(() => assertSafeOutboundUrl('http://10.1.2.3/', 'Endpoint', policy)).not.toThrow();
      expect(() => assertSafeOutboundUrl('http://10.2.0.1/', 'Endpoint', policy)).toThrow();
    } finally {
      config.adminEmails = before;
    }
  });

  test('an admin policy refuses reserved unique local addresses and allows a matching neighbour', async () => {
    const config = CONFIG as { adminEmails: string[] };
    const before = config.adminEmails;
    const refusedFor =
      (policy: Awaited<ReturnType<typeof privateEndpointPolicyFor>>) => (url: string) => {
        try {
          assertSafeOutboundUrl(url, 'Endpoint', policy);
          return false;
        } catch {
          return true;
        }
      };
    try {
      config.adminEmails = ['someone@example.com'];
      const policies = [await privateEndpointPolicyFor(ctx.user.id)];
      await viewOf(await save(['fd00::/8', 'fd20::/16']));
      policies.push(await privateEndpointPolicyFor(ctx.user.id));
      for (const policy of policies) {
        const refused = refusedFor(policy);
        expect(refused('http://[fd20:ce::254]/')).toBe(true);
        expect(refused('http://[fd00:c1::a9fe:a9fe]/')).toBe(true);
        expect(refused('http://[fd00:c1::169.254.169.254]/')).toBe(true);
        expect(refused('http://[fd00:c1::1]/')).toBe(false);
        expect(refused('http://[fd20:ce::253]/')).toBe(false);
      }
    } finally {
      config.adminEmails = before;
    }
  });

  test('cloud metadata and link-local addresses stay refused whatever is saved', async () => {
    await viewOf(
      await save(['169.254.169.254', '169.254.0.0/16', 'metadata.google.internal', 'fe80::/10'])
    );
    expect(await reaches('http://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(await reaches('http://169.254.10.1/')).toBe(false);
    expect(await reaches('http://metadata.google.internal/')).toBe(false);
    expect(await reaches('http://[fe80::1]/')).toBe(false);
  });

  test('an entry the environment variable would refuse is refused, and nothing is saved', async () => {
    const bad = [
      ['0.0.0.0/0'],
      ['10.0.0.0/0'],
      ['::/0'],
      ['not_a_host!'],
      ['10.0.0.1:99999'],
      ['allow'],
      ['ALLOW'],
      [],
    ];
    for (const entries of bad) expect((await save(entries)).status).toBe(400);
    for (const body of [{}, { entries: 'a,b' }, { entries: ['a b'] }, { entries: null, x: 1 }]) {
      expect((await ctx.authed('PUT', PATH, body)).status).toBe(400);
    }
    expect(await auditDetails()).toEqual([]);
    expect(await reaches('http://10.0.0.5/')).toBe(true);
  });

  test('following the environment again is recorded; saving the same list records nothing', async () => {
    await viewOf(await save(['10.0.0.5']));
    await viewOf(await save(['10.0.0.5']));
    expect(await viewOf(await save(null))).toEqual({
      locked: false,
      lockedBy: null,
      narrowed: false,
    });
    expect(await reaches('http://10.9.9.9/')).toBe(true);
    expect(await auditDetails()).toEqual([
      { entryCount: 1, followsEnvironment: false },
      { entryCount: 0, followsEnvironment: true },
    ]);
  });

  test('the environment locks it, and a saved list has no effect while it does', async () => {
    useStoredPrivateAllowlist(['10.0.0.5']);
    endpoints.privateProviderEndpoints = {
      block: false,
      allow: 'allow',
      lockedBy: 'PRIVATE_PROVIDER_ENDPOINTS',
    };
    const refused = await save(['192.168.1.1']);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('PRIVATE_PROVIDER_ENDPOINTS');
    const view = await viewOf(await ctx.authed('GET', '/api/v1/admin/server-settings'));
    expect(view).toEqual({ locked: true, lockedBy: 'PRIVATE_PROVIDER_ENDPOINTS', narrowed: false });
    expect(await reaches('http://10.9.9.9/')).toBe(true);
    expect(await auditDetails()).toEqual([]);
  });

  test('a lock from the block variable names that variable', async () => {
    endpoints.privateProviderEndpoints = {
      block: true,
      allow: '',
      lockedBy: 'BLOCK_PRIVATE_PROVIDER_ENDPOINTS',
    };
    const refused = await save(['192.168.1.1']);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('BLOCK_PRIVATE_PROVIDER_ENDPOINTS');
  });

  test('which variable locks the list is read from the environment', () => {
    expect(privateListLockedBy({})).toBeNull();
    expect(privateListLockedBy({ PRIVATE_PROVIDER_ENDPOINTS: '  ' })).toBeNull();
    expect(privateListLockedBy({ BLOCK_PRIVATE_PROVIDER_ENDPOINTS: '' })).toBeNull();
    expect(privateListLockedBy({ PRIVATE_PROVIDER_ENDPOINTS: 'allow' })).toBe(
      'PRIVATE_PROVIDER_ENDPOINTS'
    );
    expect(privateListLockedBy({ BLOCK_PRIVATE_PROVIDER_ENDPOINTS: '0' })).toBe(
      'BLOCK_PRIVATE_PROVIDER_ENDPOINTS'
    );
    expect(
      privateListLockedBy({
        PRIVATE_PROVIDER_ENDPOINTS: '10.0.0.5',
        BLOCK_PRIVATE_PROVIDER_ENDPOINTS: '1',
      })
    ).toBe('BLOCK_PRIVATE_PROVIDER_ENDPOINTS');
  });

  test('the block switch reads any spelling of on, and an unclear value as on', () => {
    for (const raw of ['1', 'true', 'TRUE', ' Yes ', 'on', 'blocked']) {
      expect(parseBlockPrivateEndpoints(raw)).toBe(true);
    }
    for (const raw of [undefined, '', ' ', '0', 'false', 'False', 'no', 'OFF']) {
      expect(parseBlockPrivateEndpoints(raw)).toBe(false);
    }
  });

  test('saves sent at the same moment leave memory and the database in step', async () => {
    const lists = [['10.0.0.1'], ['10.0.0.2'], null, ['10.0.0.3']];
    await Promise.all(lists.map((entries) => save(entries)));
    const [row] = await appContext()
      .asyncDb.select({ list: serverSettings.privateNetworkAllowlist })
      .from(serverSettings);
    const stored = row?.list ?? null;
    const inMemory = storedPrivateAllowlist();
    expect(stored === null ? null : stored.split(',')).toEqual(inMemory ? [...inMemory] : null);
    expect(await auditDetails()).toHaveLength(4);
  });

  test('saving leaves the other server settings as they were', async () => {
    await appContext()
      .asyncDb.insert(serverSettings)
      .values({ id: 1, signupMode: 'invite', communityStatsMode: 'off' })
      .onConflictDoUpdate({
        target: serverSettings.id,
        set: { signupMode: 'invite', communityStatsMode: 'off' },
      });
    await viewOf(await save(['10.0.0.5']));
    const [row] = await appContext()
      .asyncDb.select({
        signupMode: serverSettings.signupMode,
        communityStatsMode: serverSettings.communityStatsMode,
        list: serverSettings.privateNetworkAllowlist,
        updatedBy: serverSettings.updatedBy,
      })
      .from(serverSettings);
    expect(row).toEqual({
      signupMode: 'invite',
      communityStatsMode: 'off',
      list: '10.0.0.5',
      updatedBy: ctx.user.id,
    });
  });

  test('a saved list that no longer reads as valid allows no private address', async () => {
    await appContext().asyncDb.insert(serverSettings).values({ id: 1 }).onConflictDoNothing();
    await appContext()
      .asyncDb.update(serverSettings)
      .set({ privateNetworkAllowlist: '10.0.0.0/0' })
      .where(eq(serverSettings.id, 1));
    await loadServerFeatures(appContext().asyncDb);
    expect(await reaches('http://10.0.0.5/')).toBe(false);
  });

  test('only those who may change server settings may change it', async () => {
    await viewOf(await save(['10.0.0.5']));
    const role = async (name: string, permissions: string[]) => {
      const res = await ctx.authed('POST', '/api/v1/roles', { scope: 'server', name, permissions });
      return ((await res.json()) as { data: { id: string } }).data.id;
    };
    const reader = await createInvitee(ctx, 'settings-reader');
    const readerRole = await role('Settings reader', ['server.settings.read']);
    await ctx.authed('POST', '/api/v1/role-assignments', { userId: reader.id, roleId: readerRole });
    const seen = await viewOf(await reader.request('GET', '/api/v1/admin/server-settings'));
    expect(seen).toEqual({ locked: false, lockedBy: null, narrowed: true });
    expect((await reader.request('PUT', PATH, { entries: null })).status).toBe(403);

    const network = await createInvitee(ctx, 'network-user');
    const networkRole = await role('Network', ['server.private_network.use']);
    await ctx.authed('POST', '/api/v1/role-assignments', {
      userId: network.id,
      roleId: networkRole,
    });
    expect((await network.request('PUT', PATH, { entries: null })).status).toBe(403);

    const writer = await createInvitee(ctx, 'settings-writer');
    const writerRole = await role('Settings writer', ['server.settings.write']);
    await ctx.authed('POST', '/api/v1/role-assignments', { userId: writer.id, roleId: writerRole });
    const saved = await writer.request('PUT', PATH, { entries: ['10.0.0.6'] });
    expect(saved.status).toBe(200);
    expect(await viewOf(saved)).toEqual({
      locked: false,
      lockedBy: null,
      narrowed: true,
      entries: ['10.0.0.6'],
    });

    const member = await createInvitee(ctx, 'network-member');
    expect((await member.request('PUT', PATH, { entries: null })).status).toBe(403);
    expect((await ctx.anon('PUT', PATH, { entries: null })).status).toBe(401);
    expect(await auditDetails()).toHaveLength(2);
  });
});
