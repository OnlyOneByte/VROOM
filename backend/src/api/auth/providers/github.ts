import { GitHub } from 'arctic';
import { oauthApp } from '../../../config';
import {
  IDP_TIMEOUT_MS,
  NoVerifiedEmailError,
  type OAuthFlow,
  type OAuthProviderConfig,
} from './types';

export const githubApp = oauthApp('GITHUB', 'github');

const githubClients: Record<OAuthFlow, GitHub> = {
  login: new GitHub(githubApp.clientId, githubApp.clientSecret, githubApp.redirectUri),
  link: new GitHub(githubApp.clientId, githubApp.clientSecret, githubApp.linkRedirectUri),
};

const SCOPES = ['user:email'];

interface GitHubUser {
  id: number;
  login: string;
  name: string | null;
  email: string | null;
  avatar_url: string;
}

interface GitHubEmail {
  email: string;
  primary: boolean;
  verified: boolean;
  visibility: string | null;
}

export const githubAuthProvider: OAuthProviderConfig = {
  id: 'github',
  displayName: 'GitHub',
  supportsPKCE: false,
  createAuthorizationURL: (state, _codeVerifier, flow) => {
    return githubClients[flow].createAuthorizationURL(state, SCOPES);
  },
  validateAuthorizationCode: async (code, _codeVerifier, flow) => {
    const tokens = await githubClients[flow].validateAuthorizationCode(code);
    return {
      accessToken: tokens.accessToken(),
    };
  },
  fetchUserInfo: async (accessToken) => {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
    };

    const userRes = await fetch('https://api.github.com/user', {
      headers,
      signal: AbortSignal.timeout(IDP_TIMEOUT_MS),
    });
    if (!userRes.ok) throw new Error('Failed to fetch GitHub user info');
    const userData = (await userRes.json()) as GitHubUser;

    // /user can return an unverified email, so the verified primary comes from /user/emails.
    const emailRes = await fetch('https://api.github.com/user/emails', {
      headers,
      signal: AbortSignal.timeout(IDP_TIMEOUT_MS),
    });
    if (!emailRes.ok) throw new Error('Failed to fetch GitHub user emails');
    const emails = (await emailRes.json()) as GitHubEmail[];
    const primary = emails.find((e) => e.primary && e.verified);
    if (!primary) throw new NoVerifiedEmailError('GitHub');

    return {
      providerAccountId: String(userData.id),
      email: primary.email,
      displayName: userData.name || userData.login,
      avatarUrl: userData.avatar_url,
    };
  },
};
