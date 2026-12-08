import { githubApp } from '../../api/auth/providers/github';
import type { AUTH_PROVIDERS } from '../../api/auth/providers/registry';
import { CONFIG } from '../../config';
import type { AuthContractSubject } from './auth';

const json = (body: unknown) => Response.json(body);

export const AUTH_SUBJECTS: Record<
  keyof typeof AUTH_PROVIDERS,
  Omit<AuthContractSubject, 'provider'>
> = {
  google: {
    redirects: {
      login: CONFIG.auth.googleLoginRedirectUri,
      link: CONFIG.auth.googleLinkRedirectUri,
    },
    unverifiedResponses: () => [
      json({ sub: 'g-1', email: 'someone@example.com', name: 'Someone', email_verified: false }),
    ],
  },
  oidc: {
    redirects: {
      login: 'http://localhost:3001/api/v1/auth/callback/oidc',
      link: 'http://localhost:3001/api/v1/auth/callback/link/oidc',
    },
    unverifiedResponses: () => [
      json({ sub: 'oidc-1', email: 'someone@example.com', email_verified: false }),
    ],
  },
  github: {
    redirects: { login: githubApp.redirectUri, link: githubApp.linkRedirectUri },
    unverifiedResponses: () => [
      json({ id: 1, login: 'someone', name: null, email: null, avatar_url: '' }),
      json([{ email: 'someone@example.com', primary: true, verified: false, visibility: null }]),
    ],
  },
};
