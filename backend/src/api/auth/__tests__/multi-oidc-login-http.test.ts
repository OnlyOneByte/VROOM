import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { OidcProviderSettings } from '../../../config';
import { type FakeOidcIssuer, startFakeOidcIssuer } from '../../../test-helpers/fake-oidc-issuer';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import type { NamedOidc } from '../providers/registry';

type MutableConfig = {
  disableRateLimit: boolean;
  frontend: { url: string };
  auth: Record<string, unknown> & { oidc: Record<string, string> };
};

let ctx: TestApp;
let config: MutableConfig;
let table: Record<string, unknown>;
let issuers: Record<string, FakeOidcIssuer>;
let named: Record<string, NamedOidc>;
let restore: () => void;

function settingsFor(id: string, issuer: string, over: Partial<OidcProviderSettings> = {}) {
  const prefix = `OIDC_${id.toUpperCase().replace(/-/g, '_')}`;
  return {
    id,
    prefix,
    issuer,
    clientId: `${id}-client`,
    clientSecret: `${id}-secret`,
    redirectUri: `http://localhost:3001/api/v1/auth/callback/${id}`,
    linkRedirectUri: `http://localhost:3001/api/v1/auth/callback/link/${id}`,
    displayName: id === 'authentik' ? 'Authentik' : 'Keycloak',
    ...over,
  };
}

beforeEach(async () => {
  ctx = await createTestApp();
  const configModule = await import('../../../config');
  config = configModule.CONFIG as unknown as MutableConfig;
  const registry = await import('../providers/registry');
  const { githubApp } = await import('../providers/github');
  table = registry.SIGN_IN_PROVIDERS;
  const saved = {
    disableRateLimit: config.disableRateLimit,
    google: [config.auth.googleClientId, config.auth.googleClientSecret],
    github: { clientId: githubApp.clientId, clientSecret: githubApp.clientSecret },
    oidc: { ...config.auth.oidc },
  };
  config.disableRateLimit = true;
  Object.assign(config.auth, { googleClientId: '', googleClientSecret: '' });
  Object.assign(githubApp, { clientId: '', clientSecret: '' });
  Object.assign(config.auth.oidc, { issuer: '', clientId: '', clientSecret: '' });

  issuers = {
    authentik: startFakeOidcIssuer({
      sub: 'same-sub',
      email: 'a@example.com',
      email_verified: true,
    }),
    keycloak: startFakeOidcIssuer({
      sub: 'same-sub',
      email: 'k@example.com',
      email_verified: true,
    }),
  };
  named = registry.namedOidcProviders([
    settingsFor('authentik', issuers.authentik.issuer),
    settingsFor('keycloak', issuers.keycloak.issuer),
    settingsFor('zitadel', 'https://zitadel.example.com', { clientSecret: '' }),
  ]);
  for (const [id, entry] of Object.entries(named)) {
    table[id] = entry.descriptor;
    await entry.oidc.discover();
  }
  restore = () => {
    for (const id of Object.keys(named)) delete table[id];
    config.disableRateLimit = saved.disableRateLimit;
    Object.assign(config.auth, {
      googleClientId: saved.google[0],
      googleClientSecret: saved.google[1],
    });
    Object.assign(githubApp, saved.github);
    Object.assign(config.auth.oidc, saved.oidc);
  };
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  restore();
  for (const issuer of Object.values(issuers)) issuer.stop();
  ctx.close();
});

async function startLogin(id: string) {
  const start = await ctx.app.request(`/api/v1/auth/login/${id}`);
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get('location') ?? '');
  return {
    authorize,
    cookie: (start.headers.get('set-cookie') ?? '').split(';')[0] ?? '',
    state: authorize.searchParams.get('state') ?? '',
  };
}

async function finishLogin(path: string, state: string, cookie: string) {
  const done = await ctx.app.request(`${path}?code=idp-code&state=${state}`, {
    headers: { Cookie: cookie },
  });
  return done.headers.get('location');
}

async function signIn(id: string): Promise<string | null> {
  const { authorize, cookie, state } = await startLogin(id);
  const back = new URL(authorize.searchParams.get('redirect_uri') ?? '');
  return finishLogin(back.pathname, state, cookie);
}

describe('several OIDC identity providers at once', () => {
  test('lists every fully configured provider, and leaves out a half-configured one', async () => {
    const res = await ctx.anon('GET', '/api/v1/auth/providers');
    expect((await json<{ data: unknown }>(res)).data).toEqual([
      { id: 'authentik', displayName: 'Authentik' },
      { id: 'keycloak', displayName: 'Keycloak' },
    ]);
    expect(named.zitadel?.oidc.missingSettings()).toEqual(['OIDC_ZITADEL_CLIENT_SECRET']);
    const off = await ctx.app.request('/api/v1/auth/login/zitadel');
    expect(off.headers.get('location')).toBe(
      `${config.frontend.url}/auth?auth_error=unknown_provider`
    );
  });

  test('each provider sends the user to its own issuer with its own client and callback', async () => {
    for (const id of ['authentik', 'keycloak']) {
      const { authorize } = await startLogin(id);
      expect(authorize.origin).toBe(issuers[id]?.issuer);
      expect(authorize.searchParams.get('client_id')).toBe(`${id}-client`);
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
      expect(new URL(authorize.searchParams.get('redirect_uri') ?? '').pathname).toBe(
        `/api/v1/auth/callback/${id}`
      );
    }
  });

  test('the same subject at two issuers is two separate accounts', async () => {
    expect(await signIn('authentik')).toBe(`${config.frontend.url}/dashboard`);
    expect(await signIn('keycloak')).toBe(`${config.frontend.url}/dashboard`);
    const rows = (await ctx.sql.all(
      "SELECT u.email, p.provider_type, p.provider_account_id FROM user_providers p JOIN users u ON u.id = p.user_id WHERE p.domain = 'auth' ORDER BY u.email"
    )) as { email: string; provider_type: string; provider_account_id: string }[];
    expect(rows).toEqual([
      {
        email: 'a@example.com',
        provider_type: 'authentik',
        provider_account_id: `${issuers.authentik?.issuer}|same-sub`,
      },
      {
        email: 'k@example.com',
        provider_type: 'keycloak',
        provider_account_id: `${issuers.keycloak?.issuer}|same-sub`,
      },
    ]);
  });

  test('a sign-in started with one provider is refused at another provider’s callback', async () => {
    const { cookie, state } = await startLogin('authentik');
    expect(await finishLogin('/api/v1/auth/callback/keycloak', state, cookie)).toBe(
      `${config.frontend.url}/auth?auth_error=invalid_state`
    );
    expect(issuers.keycloak?.tokenRequests).toHaveLength(0);
    expect(issuers.authentik?.tokenRequests).toHaveLength(0);
  });
});

describe('OIDC_PROVIDERS', () => {
  test('parses a comma-separated list of ids', async () => {
    const { oidcProviderIdsSchema } = await import('../../../config');
    expect(oidcProviderIdsSchema.parse(' authentik, keycloak ,')).toEqual([
      'authentik',
      'keycloak',
    ]);
    expect(oidcProviderIdsSchema.parse(undefined)).toEqual([]);
  });

  test.each([
    ['an id that is not lowercase letters, digits and dashes', 'Key_Cloak'],
    ['a built-in provider id', 'github'],
    ['a callback path segment', 'link'],
    ['the same id twice', 'authentik,authentik'],
  ])('refuses %s', async (_label, value) => {
    const { oidcProviderIdsSchema } = await import('../../../config');
    expect(oidcProviderIdsSchema.safeParse(value).success).toBe(false);
  });
});
