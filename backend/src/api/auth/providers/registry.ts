import { z } from 'zod';
import {
  CONFIG,
  type OAuthApp,
  type OidcProviderSettings,
  oidcProviderSettings,
} from '../../../config';
import type { Availability, ProviderDescriptor } from '../../providers/descriptor';
import {
  instantiateServerProvider,
  lookupDescriptor,
  type ProviderRow,
  type ServerInstantiationSpec,
} from '../../providers/instantiate';
import type { KindRegistry } from '../../providers/registries';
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
> & { configured: () => boolean; settings: string; prepare?: () => Promise<void> };

interface SignInSetup {
  configured: () => boolean;
  settings: string;
  ready?: () => boolean;
  prepare?: () => Promise<void>;
}

function appSetup(app: OAuthApp): SignInSetup {
  return { configured: () => !!(app.clientId && app.clientSecret), settings: app.settings };
}

function authDescriptor(
  provider: OAuthProviderConfig,
  description: string,
  { configured, settings, ready = () => true, prepare }: SignInSetup
): AuthProviderDescriptor {
  return {
    configured,
    settings,
    ...(prepare && { prepare }),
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
    prepare: ensureOidcDiscovered,
  }),
} satisfies Record<string, AuthProviderDescriptor>;

export interface NamedOidc {
  oidc: OidcProvider;
  descriptor: AuthProviderDescriptor;
}

export function namedOidcProviders(list: OidcProviderSettings[]): Record<string, NamedOidc> {
  const builtIn = list.filter((settings) => Object.hasOwn(AUTH_PROVIDERS, settings.id));
  if (builtIn.length > 0) {
    throw new Error(
      `OIDC_PROVIDERS can't use a built-in sign-in id (${builtIn.map((s) => s.id).join(', ')}); built-in ids are ${Object.keys(AUTH_PROVIDERS).join(', ')}`
    );
  }
  return Object.fromEntries(
    list.map((settings) => {
      const oidc = createOidcProvider(settings.id, settings, settings.prefix);
      const descriptor = authDescriptor(oidc.provider, OIDC_DESCRIPTION_DEFAULT, {
        configured: oidc.configured,
        settings: `${settings.prefix}_ISSUER/CLIENT_ID/CLIENT_SECRET`,
        ready: oidc.discovered,
        prepare: oidc.ensureDiscovered,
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

export async function ensureSignInProvidersDiscovered(only?: string): Promise<void> {
  const table = SIGN_IN_PROVIDERS;
  if (only !== undefined) {
    await (Object.hasOwn(table, only) ? table[only]?.prepare?.() : undefined);
    return;
  }
  await Promise.all(Object.values(table).map((descriptor) => descriptor.prepare?.()));
}

const SIGN_IN_INSTANTIATION: ServerInstantiationSpec<
  'auth',
  void,
  OAuthProviderConfig,
  AuthFeatures
> = {
  descriptorOf: (row) => lookupDescriptor(SIGN_IN_PROVIDERS, row.providerType),
  unsupported: (providerType) => `Unsupported sign-in provider: ${providerType}`,
  input: () => undefined,
};

export const SIGN_IN_REGISTRY = {
  descriptors: SIGN_IN_PROVIDERS,
  instantiate: (row: ProviderRow): OAuthProviderConfig =>
    instantiateServerProvider(SIGN_IN_INSTANTIATION, row).instance,
} satisfies KindRegistry;

function signInRow(id: string): ProviderRow {
  return { id, userId: '', domain: 'auth', providerType: id, credentials: '', config: {} };
}

function signInDescriptor(id: string): AuthProviderDescriptor | undefined {
  return lookupDescriptor(SIGN_IN_PROVIDERS, id);
}

function instantiateSignIn(id: string): OAuthProviderConfig {
  return SIGN_IN_REGISTRY.instantiate(signInRow(id));
}

export function getProvider(id: string): OAuthProviderConfig | undefined {
  return signInDescriptor(id) ? instantiateSignIn(id) : undefined;
}

export function getEnabledProvider(id: string): OAuthProviderConfig | undefined {
  return signInDescriptor(id)?.availability() === 'available' ? instantiateSignIn(id) : undefined;
}

export function getEnabledProviders(): OAuthProviderConfig[] {
  return Object.entries(SIGN_IN_PROVIDERS)
    .filter(([, descriptor]) => descriptor.availability() === 'available')
    .map(([id]) => instantiateSignIn(id));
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
