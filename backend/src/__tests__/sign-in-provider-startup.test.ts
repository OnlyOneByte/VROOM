import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubApp } from '../api/auth/providers/github';
import {
  type AuthProviderDescriptor,
  requireSignInProvider,
  SIGN_IN_PROVIDERS,
} from '../api/auth/providers/registry';
import { CONFIG, oauthApp } from '../config';

const config = CONFIG as unknown as {
  env: string;
  auth: Record<string, unknown> & { oidc: Record<string, string> };
};
const table = SIGN_IN_PROVIDERS;
let saved: {
  env: string;
  google: Record<string, unknown>;
  github: { clientId: string; clientSecret: string };
  oidc: Record<string, string>;
};

beforeEach(() => {
  saved = {
    env: config.env,
    google: {
      googleClientId: config.auth.googleClientId,
      googleClientSecret: config.auth.googleClientSecret,
    },
    github: { clientId: githubApp.clientId, clientSecret: githubApp.clientSecret },
    oidc: { ...config.auth.oidc },
  };
  config.env = 'production';
  Object.assign(config.auth, { googleClientId: '', googleClientSecret: '' });
  Object.assign(githubApp, { clientId: '', clientSecret: '' });
  Object.assign(config.auth.oidc, { issuer: '', clientId: '', clientSecret: '' });
});

afterEach(() => {
  config.env = saved.env;
  Object.assign(config.auth, saved.google);
  Object.assign(githubApp, saved.github);
  Object.assign(config.auth.oidc, saved.oidc);
  delete table['example-new-type'];
});

function startupErrors(): string[] {
  const exit = spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('exited');
  }) as typeof process.exit);
  const error = spyOn(console, 'error').mockImplementation(() => {});
  try {
    requireSignInProvider();
    return [];
  } catch {
    return error.mock.calls.map((call) => String(call[0]));
  } finally {
    exit.mockRestore();
    error.mockRestore();
  }
}

describe('production startup needs a sign-in provider', () => {
  test('refuses to start with none configured, and names every provider’s settings', () => {
    const message = startupErrors().join('\n');
    expect(message).toContain('a sign-in provider');
    for (const descriptor of Object.values(table)) expect(message).toContain(descriptor.settings);
    expect(message).toContain('GITHUB_CLIENT_ID/SECRET');
  });

  test.each([
    ['Google', () => Object.assign(config.auth, { googleClientId: 'id', googleClientSecret: 's' })],
    ['GitHub', () => Object.assign(githubApp, { clientId: 'id', clientSecret: 'secret' })],
    [
      'OIDC',
      () =>
        Object.assign(config.auth.oidc, {
          issuer: 'https://id.example.com',
          clientId: 'id',
          clientSecret: 'secret',
        }),
    ],
  ])('starts with only %s configured', (_name, configure) => {
    configure();
    expect(startupErrors()).toEqual([]);
  });

  test('half of a provider is not enough', () => {
    config.auth.oidc.issuer = 'https://id.example.com';
    config.auth.oidc.clientId = 'id';
    githubApp.clientId = 'id';
    expect(startupErrors().join('\n')).toContain('a sign-in provider');
  });

  test('a provider added to the registry counts without touching the startup check', () => {
    table['example-new-type'] = {
      ...(table.github as AuthProviderDescriptor),
      configured: () => true,
      settings: 'EXAMPLE_CLIENT_ID/SECRET',
    } as AuthProviderDescriptor;
    expect(startupErrors()).toEqual([]);
  });

  test('outside production it never refuses', () => {
    config.env = 'development';
    expect(startupErrors()).toEqual([]);
  });
});

describe('the server entrypoint', () => {
  test('checks for a sign-in provider before it touches the database', () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'index.ts'),
      'utf8'
    );
    const check = source.indexOf('\nrequireSignInProvider();');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(source.indexOf('await runMigrations()'));
  });
});

describe('oauthApp reads a provider’s settings from its environment prefix', () => {
  const NAMES = ['CLIENT_ID', 'CLIENT_SECRET', 'REDIRECT_URI', 'LINK_REDIRECT_URI'];
  afterEach(() => {
    for (const name of NAMES) {
      delete process.env[`EXAMPLE_ONE_${name}`];
      delete process.env[`EXAMPLE_TWO_${name}`];
    }
  });

  test('defaults the callbacks from the provider id', () => {
    Object.assign(process.env, { EXAMPLE_ONE_CLIENT_ID: 'id', EXAMPLE_ONE_CLIENT_SECRET: 's' });
    expect(oauthApp('EXAMPLE_ONE', 'example-one')).toEqual({
      clientId: 'id',
      clientSecret: 's',
      redirectUri: 'http://localhost:3001/api/v1/auth/callback/example-one',
      linkRedirectUri: 'http://localhost:3001/api/v1/auth/callback/link/example-one',
      settings: 'EXAMPLE_ONE_CLIENT_ID/SECRET',
    });
  });

  test('derives the link callback from a configured login callback', () => {
    Object.assign(process.env, {
      EXAMPLE_TWO_REDIRECT_URI: 'https://cars.example.com/api/v1/auth/callback/example-two',
    });
    const app = oauthApp('EXAMPLE_TWO', 'example-two');
    expect(app.clientId).toBe('');
    expect(app.linkRedirectUri).toBe(
      'https://cars.example.com/api/v1/auth/callback/link/example-two'
    );
  });

  test('returns the same settings object for the same provider', () => {
    expect(oauthApp('GITHUB', 'github')).toBe(githubApp);
  });

  test('keeps a different provider id under the same prefix apart', () => {
    const first = oauthApp('VROOM_TEST_SHARED_PREFIX', 'first-app');
    const second = oauthApp('VROOM_TEST_SHARED_PREFIX', 'second-app');
    expect(first.redirectUri).toContain('/callback/first-app');
    expect(second.redirectUri).toContain('/callback/second-app');
  });
});
