import { CodeChallengeMethod, OAuth2Client } from 'arctic';
import { CONFIG } from '../../../config';
import { logger } from '../../../utils/logger';
import {
  IDP_TIMEOUT_MS,
  NoVerifiedEmailError,
  type OAuthFlow,
  type OAuthProviderConfig,
} from './types';

const SCOPES = ['openid', 'profile', 'email'];

interface OidcEndpoints {
  authorization: string;
  token: string;
  userinfo: string;
}

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  linkRedirectUri: string;
  displayName: string;
}

export interface OidcProvider {
  provider: OAuthProviderConfig;
  configured: () => boolean;
  discovered: () => boolean;
  discover: () => Promise<void>;
  ensureDiscovered: () => Promise<void>;
  missingSettings: () => string[];
}

const DISCOVERY_TIMEOUT_MS = 5_000;
const RETRY_AFTER_MS = 30_000;

function describeClaim(value: unknown): string {
  if (value === undefined) return 'missing';
  if (typeof value === 'boolean' || typeof value === 'string') return String(value).slice(0, 32);
  return `a ${value === null ? 'null' : typeof value}`;
}

function readEndpoints(
  doc: Record<string, unknown>,
  issuer: string,
  issuerSetting: string
): OidcEndpoints {
  if (typeof doc.issuer !== 'string' || doc.issuer.replace(/\/+$/, '') !== issuer) {
    throw new Error(`discovery names a different issuer than ${issuerSetting}`);
  }
  const { authorization_endpoint, token_endpoint, userinfo_endpoint } = doc;
  if (
    typeof authorization_endpoint !== 'string' ||
    typeof token_endpoint !== 'string' ||
    typeof userinfo_endpoint !== 'string'
  ) {
    throw new Error('discovery is missing the authorization, token or userinfo endpoint');
  }
  return {
    authorization: authorization_endpoint,
    token: token_endpoint,
    userinfo: userinfo_endpoint,
  };
}

export function createOidcProvider(
  id: string,
  settings: OidcSettings,
  envPrefix: string
): OidcProvider {
  let endpoints: OidcEndpoints | null = null;
  let lastAttemptAt = 0;
  let inFlight: Promise<void> | null = null;
  let warnedPartialConfig = false;

  const issuerUrl = () => settings.issuer.replace(/\/+$/, '');
  const configured = () => !!(settings.issuer && settings.clientId && settings.clientSecret);

  function missingSettings(): string[] {
    const values = {
      [`${envPrefix}_ISSUER`]: settings.issuer,
      [`${envPrefix}_CLIENT_ID`]: settings.clientId,
      [`${envPrefix}_CLIENT_SECRET`]: settings.clientSecret,
    };
    const missing = Object.entries(values).flatMap(([name, value]) => (value ? [] : [name]));
    return missing.length === Object.keys(values).length ? [] : missing;
  }

  async function discover(): Promise<void> {
    endpoints = null;
    lastAttemptAt = Date.now();
    const missing = missingSettings();
    if (missing.length > 0 && !warnedPartialConfig) {
      warnedPartialConfig = true;
      logger.warn(`OIDC sign-in is off: set ${missing.join(' and ')} too, or unset the others`, {
        provider: id,
      });
    }
    if (!configured()) return;
    const issuer = issuerUrl();
    try {
      const res = await fetch(`${issuer}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`discovery returned HTTP ${res.status}`);
      const doc = (await res.json()) as Record<string, unknown>;
      endpoints = readEndpoints(doc, issuer, `${envPrefix}_ISSUER`);
    } catch (error) {
      logger.error('OIDC discovery failed; it is retried on a later sign-in request', {
        provider: id,
        issuer,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function ensureDiscovered(): Promise<void> {
    if (endpoints || !configured()) return;
    if (!inFlight && Date.now() - lastAttemptAt < RETRY_AFTER_MS) return;
    inFlight ??= discover().finally(() => {
      inFlight = null;
    });
    await inFlight;
  }

  function discovered(): OidcEndpoints {
    if (!endpoints) throw new Error('OIDC provider has not been discovered');
    return endpoints;
  }

  function client(flow: OAuthFlow): OAuth2Client {
    const redirect = flow === 'link' ? settings.linkRedirectUri : settings.redirectUri;
    return new OAuth2Client(settings.clientId, settings.clientSecret, redirect);
  }

  const provider: OAuthProviderConfig = {
    id,
    get displayName() {
      return settings.displayName;
    },
    supportsPKCE: true,
    createAuthorizationURL: (state, codeVerifier, flow) =>
      client(flow).createAuthorizationURLWithPKCE(
        discovered().authorization,
        state,
        CodeChallengeMethod.S256,
        // biome-ignore lint/style/noNonNullAssertion: codeVerifier is guaranteed present for PKCE providers
        codeVerifier!,
        SCOPES
      ),
    validateAuthorizationCode: async (code, codeVerifier, flow) => {
      const tokens = await client(flow).validateAuthorizationCode(
        discovered().token,
        code,
        codeVerifier ?? null
      );
      return { accessToken: tokens.accessToken() };
    },
    fetchUserInfo: async (accessToken) => {
      const res = await fetch(discovered().userinfo, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(IDP_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error('Failed to fetch OIDC user info');
      const data = (await res.json()) as {
        sub?: unknown;
        email?: unknown;
        email_verified?: unknown;
        name?: unknown;
        preferred_username?: unknown;
        picture?: unknown;
      };
      const verified = data.email_verified === true || data.email_verified === 'true';
      if (!verified || typeof data.email !== 'string') {
        logger.warn('OIDC sign-in refused: the user info has no verified email', {
          provider: settings.displayName,
          email: typeof data.email === 'string' ? 'present' : 'missing',
          emailVerified: describeClaim(data.email_verified),
        });
        throw new NoVerifiedEmailError(settings.displayName);
      }
      if (typeof data.sub !== 'string' || data.sub === '') {
        throw new Error('OIDC user info has no subject');
      }
      const name = [data.name, data.preferred_username].find(
        (value): value is string => typeof value === 'string' && value !== ''
      );
      return {
        providerAccountId: `${issuerUrl()}|${data.sub}`,
        email: data.email,
        displayName: name ?? data.email,
        avatarUrl: typeof data.picture === 'string' ? data.picture : undefined,
      };
    },
  };

  return {
    provider,
    configured,
    discovered: () => endpoints !== null,
    discover,
    ensureDiscovered,
    missingSettings,
  };
}

const defaultOidc = createOidcProvider('oidc', CONFIG.auth.oidc, 'OIDC');

export const oidcAuthProvider = defaultOidc.provider;
export const oidcConfigured = defaultOidc.configured;
export const oidcDiscovered = defaultOidc.discovered;
export const discoverOidc = defaultOidc.discover;
export const ensureOidcDiscovered = defaultOidc.ensureDiscovered;
export const missingOidcSettings = defaultOidc.missingSettings;
