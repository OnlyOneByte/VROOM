import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { CONFIG } from '../../../config';
import { startFakeOidcIssuer } from '../../../test-helpers/fake-oidc-issuer';
import * as encryption from '../../../utils/encryption';
import * as outboundUrl from '../../../utils/outbound-url';
import { githubApp } from '../../auth/providers/github';
import { discoverOidc } from '../../auth/providers/oidc';
import {
  type AuthProviderDescriptor,
  getEnabledProvider,
  getEnabledProviders,
  getProvider,
  namedOidcProviders,
  SIGN_IN_PROVIDERS,
} from '../../auth/providers/registry';
import { PROVIDER_REGISTRIES } from '../registries';

const auth = CONFIG.auth as unknown as Record<string, unknown> & { oidc: Record<string, string> };
const table = SIGN_IN_PROVIDERS as Record<string, AuthProviderDescriptor>;
const saved = {
  google: { googleClientId: auth.googleClientId, googleClientSecret: auth.googleClientSecret },
  github: { clientId: githubApp.clientId, clientSecret: githubApp.clientSecret },
  oidc: { ...auth.oidc },
};
const issuer = startFakeOidcIssuer({ sub: 's', email: 'a@example.com', email_verified: true });
const NAMED_ID = 'getter-keycloak';
const SIGN_IN_KINDS = ['google', 'github', 'oidc', NAMED_ID] as const;

beforeAll(async () => {
  Object.assign(auth, { googleClientId: 'g-id', googleClientSecret: 'g-secret' });
  Object.assign(githubApp, { clientId: 'gh-id', clientSecret: 'gh-secret' });
  Object.assign(auth.oidc, { issuer: issuer.issuer, clientId: 'o-id', clientSecret: 'o-secret' });
  await discoverOidc();
  const named = namedOidcProviders([
    {
      id: NAMED_ID,
      prefix: 'OIDC_GETTER_KEYCLOAK',
      issuer: issuer.issuer,
      clientId: 'k-id',
      clientSecret: 'k-secret',
      redirectUri: `http://localhost:3001/api/v1/auth/callback/${NAMED_ID}`,
      linkRedirectUri: `http://localhost:3001/api/v1/auth/callback/link/${NAMED_ID}`,
      displayName: 'Keycloak',
    },
  ])[NAMED_ID];
  if (!named) throw new Error('named OIDC provider was not built');
  await named.oidc.discover();
  table[NAMED_ID] = named.descriptor;
});

afterAll(async () => {
  delete table[NAMED_ID];
  Object.assign(auth, saved.google);
  Object.assign(githubApp, saved.github);
  Object.assign(auth.oidc, saved.oidc);
  issuer.stop();
  await discoverOidc();
});

function directlyCreated(id: string) {
  const descriptor = table[id];
  if (!descriptor) throw new Error(`no sign-in descriptor ${id}`);
  return descriptor.create();
}

describe('every sign-in kind still signs in through the shared instantiation', () => {
  test.each(SIGN_IN_KINDS)('%s: each getter returns the provider its descriptor builds', (id) => {
    const expected = directlyCreated(id);
    expect(table[id]?.availability()).toBe('available');
    expect(getProvider(id)).toBe(expected);
    expect(getEnabledProvider(id)).toBe(expected);
    expect(getEnabledProviders()).toContain(expected);
  });

  test.each(SIGN_IN_KINDS)('%s: a saved sign-in row with stored fields still resolves', (id) => {
    const instantiate = PROVIDER_REGISTRIES.auth.instantiate;
    if (!instantiate) throw new Error('auth cannot instantiate');
    const decrypt = spyOn(encryption, 'decrypt');
    const policy = spyOn(outboundUrl, 'privateEndpointPolicyFor');
    try {
      const provider = instantiate({
        id: `row-${id}`,
        userId: 'someone',
        domain: 'auth',
        providerType: id,
        credentials: 'opaque-ciphertext',
        config: { clientId: 'saved', accountEmail: 'me@example.com' },
      });
      expect(provider).toBe(directlyCreated(id));
      expect(decrypt).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
    } finally {
      decrypt.mockRestore();
      policy.mockRestore();
    }
  });

  test('the getters go through the shared validate-then-create path', () => {
    const descriptor = table.google;
    if (!descriptor) throw new Error('no google sign-in');
    const validate = spyOn(descriptor.config.schema, 'safeParse');
    try {
      getProvider('google');
      getEnabledProvider('google');
      expect(validate).toHaveBeenCalledTimes(2);
    } finally {
      validate.mockRestore();
    }
  });

  test('unknown, empty and inherited ids still return nothing', () => {
    for (const id of ['unknown', '', 'toString', '__proto__']) {
      expect(getProvider(id)).toBeUndefined();
      expect(getEnabledProvider(id)).toBeUndefined();
    }
  });

  test('a configured but unavailable kind is not enabled and is not listed', () => {
    Object.assign(githubApp, { clientId: '', clientSecret: '' });
    try {
      const github = directlyCreated('github');
      expect(getProvider('github')).toBe(github);
      expect(getEnabledProvider('github')).toBeUndefined();
      expect(getEnabledProviders()).not.toContain(github);
    } finally {
      Object.assign(githubApp, { clientId: 'gh-id', clientSecret: 'gh-secret' });
    }
  });
});
