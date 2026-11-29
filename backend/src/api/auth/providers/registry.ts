import { z } from 'zod';
import {
  CONFIG,
  type OAuthApp,
  type OidcProviderSettings,
  oidcProviderSettings,
} from '../../../config';
import type { Availability, ProviderDescriptor } from '../../providers/descriptor';
import { githubApp, githubAuthProvider } from './github';
import { googleAuthProvider } from './google';
import {
  createOidcProvider,
  discoverOidc,
  ensureOidcDiscovered,
  type OidcProvider,
  oidcAuthProvider,
  oidcConfigured,
  oidcDiscovered,
} from './oidc';
import type { OAuthProviderConfig } from './types';

export type { OAuthProviderConfig, OAuthTokens, OAuthUserInfo } from './types';

export interface AuthFeatures {
  pkce: boolean;
  verifiedEmail: boolean;
}

export type AuthProviderDescriptor = ProviderDescriptor<
  'auth',
  void,
  OAuthProviderConfig,
  AuthFeatures
> & { configured: () => boolean; settings: string };

interface SignInSetup {
  configured: () => boolean;
  settings: string;
  ready?: () => boolean;
}

function appSetup(app: OAuthApp): SignInSetup {
  return { configured: () => !!(app.clientId && app.clientSecret), settings: app.settings };
}

function authDescriptor(
  provider: OAuthProviderConfig,
  description: string,
  { configured, settings, ready = () => true }: SignInSetup
): AuthProviderDescriptor {
  return {
    configured,
    settings,
    capability: 'auth',
    get label() {
      return provider.displayName;
    },
    description,
    scope: 'server',
    availability: (): Availability => (configured() && ready() ? 'available' : 'hidden'),
    config: { schema: z.strictObject({}), fields: [] },
    secrets: [],
    connect: 'oauth',
    features: { pkce: provider.supportsPKCE, verifiedEmail: true },
    create: () => provider,
  };
}

const OIDC_DESCRIPTION_DEFAULT = 'Sign in with your own OpenID Connect identity provider';

export const AUTH_PROVIDERS = {
  google: authDescriptor(googleAuthProvider, 'Sign in with a Google account', {
    configured: () => !!(CONFIG.auth.googleClientId && CONFIG.auth.googleClientSecret),
    settings: 'GOOGLE_CLIENT_ID/SECRET',
  }),
  github: authDescriptor(githubAuthProvider, 'Sign in with a GitHub account', appSetup(githubApp)),
  oidc: authDescriptor(oidcAuthProvider, 'Sign in with your own OpenID Connect identity provider', {
    configured: oidcConfigured,
    settings: 'OIDC_ISSUER/CLIENT_ID/CLIENT_SECRET',
    ready: oidcDiscovered,
  }),
} satisfies Record<string, AuthProviderDescriptor>;

export interface NamedOidc {
  oidc: OidcProvider;
  descriptor: AuthProviderDescriptor;
}

export function namedOidcProviders(list: OidcProviderSettings[]): Record<string, NamedOidc> {
  return Object.fromEntries(
    list.map((settings) => {
      const oidc = createOidcProvider(settings.id, settings, settings.prefix);
      const descriptor = authDescriptor(oidc.provider, OIDC_DESCRIPTION_DEFAULT, {
        configured: oidc.configured,
        settings: `${settings.prefix}_ISSUER/CLIENT_ID/CLIENT_SECRET`,
        ready: oidc.discovered,
      });
      return [settings.id, { oidc, descriptor }];
    })
  );
}

const NAMED_OIDC = namedOidcProviders(oidcProviderSettings());

export const SIGN_IN_PROVIDERS: Record<string, AuthProviderDescriptor> = {
  ...AUTH_PROVIDERS,
  ...Object.fromEntries(Object.entries(NAMED_OIDC).map(([id, named]) => [id, named.descriptor])),
};

export async function discoverSignInProviders(): Promise<void> {
  await Promise.all([
    discoverOidc(),
    ...Object.values(NAMED_OIDC).map(({ oidc }) => oidc.discover()),
  ]);
}

export async function ensureSignInProvidersDiscovered(): Promise<void> {
  await Promise.all([
    ensureOidcDiscovered(),
    ...Object.values(NAMED_OIDC).map(({ oidc }) => oidc.ensureDiscovered()),
  ]);
}

function descriptorFor(id: string): AuthProviderDescriptor | undefined {
  const table = SIGN_IN_PROVIDERS;
  return Object.hasOwn(table, id) ? table[id] : undefined;
}

export function getProvider(id: string): OAuthProviderConfig | undefined {
  return descriptorFor(id)?.create();
}

export function getEnabledProvider(id: string): OAuthProviderConfig | undefined {
  const descriptor = descriptorFor(id);
  return descriptor?.availability() === 'available' ? descriptor.create() : undefined;
}

export function getEnabledProviders(): OAuthProviderConfig[] {
  const table = SIGN_IN_PROVIDERS;
  return Object.values(table)
    .filter((descriptor) => descriptor.availability() === 'available')
    .map((descriptor) => descriptor.create());
}

export function hasSignInProvider(): boolean {
  const table = SIGN_IN_PROVIDERS;
  return Object.values(table).some((descriptor) => descriptor.configured());
}

export function requireSignInProvider(): void {
  if (CONFIG.env !== 'production' || hasSignInProvider()) return;
  const table = SIGN_IN_PROVIDERS;
  const settings = Object.values(table).map((descriptor) => descriptor.settings);
  console.error('❌ Missing required production configuration:');
  console.error(`  - a sign-in provider (one of ${settings.join(', ')})`);
  process.exit(1);
}
