import { z } from 'zod';
import { CONFIG, type OAuthApp } from '../../../config';
import type { Availability, ProviderDescriptor } from '../../providers/descriptor';
import { githubApp, githubAuthProvider } from './github';
import { googleAuthProvider } from './google';
import { oidcAuthProvider, oidcConfigured, oidcDiscovered } from './oidc';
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

function descriptorFor(id: string): AuthProviderDescriptor | undefined {
  const table: Record<string, AuthProviderDescriptor> = AUTH_PROVIDERS;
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
  const table: Record<string, AuthProviderDescriptor> = AUTH_PROVIDERS;
  return Object.values(table)
    .filter((descriptor) => descriptor.availability() === 'available')
    .map((descriptor) => descriptor.create());
}

export function hasSignInProvider(): boolean {
  const table: Record<string, AuthProviderDescriptor> = AUTH_PROVIDERS;
  return Object.values(table).some((descriptor) => descriptor.configured());
}

export function requireSignInProvider(): void {
  if (CONFIG.env !== 'production' || hasSignInProvider()) return;
  const table: Record<string, AuthProviderDescriptor> = AUTH_PROVIDERS;
  const settings = Object.values(table).map((descriptor) => descriptor.settings);
  console.error('❌ Missing required production configuration:');
  console.error(`  - a sign-in provider (one of ${settings.join(', ')})`);
  process.exit(1);
}
