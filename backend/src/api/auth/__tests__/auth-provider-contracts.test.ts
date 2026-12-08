import { afterAll, describe, expect, test } from 'bun:test';
import { CONFIG } from '../../../config';
import { startFakeOidcIssuer } from '../../../test-helpers/fake-oidc-issuer';
import { describeAuthContract } from '../../../test-helpers/provider-contracts/auth';
import { AUTH_SUBJECTS } from '../../../test-helpers/provider-contracts/auth-subjects';
import { discoverOidc } from '../providers/oidc';
import { AUTH_PROVIDERS, type NamedOidc, namedOidcProviders } from '../providers/registry';

const oidcConfig = CONFIG.auth.oidc as { -readonly [K in keyof typeof CONFIG.auth.oidc]: string };
const previousOidc = { ...oidcConfig };
const issuer = startFakeOidcIssuer({
  sub: 'oidc-1',
  email: 'someone@example.com',
  email_verified: true,
});
Object.assign(oidcConfig, {
  issuer: issuer.issuer,
  clientId: 'vroom',
  clientSecret: 'oidc-secret',
  redirectUri: 'http://localhost:3001/api/v1/auth/callback/oidc',
  linkRedirectUri: 'http://localhost:3001/api/v1/auth/callback/link/oidc',
});
await discoverOidc();
const named = namedOidcProviders([
  {
    id: 'keycloak',
    prefix: 'OIDC_KEYCLOAK',
    issuer: issuer.issuer,
    clientId: 'vroom-keycloak',
    clientSecret: 'keycloak-secret',
    redirectUri: 'http://localhost:3001/api/v1/auth/callback/keycloak',
    linkRedirectUri: 'http://localhost:3001/api/v1/auth/callback/link/keycloak',
    displayName: 'Keycloak',
  },
]);
await named.keycloak?.oidc.discover();
afterAll(async () => {
  Object.assign(oidcConfig, previousOidc);
  issuer.stop();
  await discoverOidc();
});

const json = (body: unknown) => Response.json(body);

for (const [id, descriptor] of Object.entries(AUTH_PROVIDERS)) {
  const subject = AUTH_SUBJECTS[id as keyof typeof AUTH_PROVIDERS];
  describeAuthContract(id, { provider: descriptor.create(), ...subject });
}

describeAuthContract('keycloak (a named OIDC provider)', {
  provider: (named.keycloak as NamedOidc).descriptor.create(),
  redirects: {
    login: 'http://localhost:3001/api/v1/auth/callback/keycloak',
    link: 'http://localhost:3001/api/v1/auth/callback/link/keycloak',
  },
  unverifiedResponses: () => [
    json({ sub: 'oidc-1', email: 'someone@example.com', email_verified: false }),
  ],
});

describe('auth contract coverage', () => {
  test('every auth provider runs the auth contract', () => {
    expect(Object.keys(AUTH_SUBJECTS).sort()).toEqual(Object.keys(AUTH_PROVIDERS).sort());
  });
});
