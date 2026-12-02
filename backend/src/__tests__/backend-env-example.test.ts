import { afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG, validateProductionConfig } from '../config';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../test-helpers/http-client';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = join(HERE, '..');
const REPO_ROOT = join(HERE, '..', '..', '..');

const BACKEND_ENV_EXAMPLE = 'backend/.env.example';

const SCHEMA_KEY = /^ {2}([A-Z][A-Z0-9_]*):/gm;
const ENV_FILE_KEY = /^([A-Z][A-Z0-9_]*)=(.*)$/gm;
const PROCESS_ENV_READ = /process\.env\.([A-Z][A-Z0-9_]*)/g;
const OAUTH_APP_READ = /oauthApp\('([A-Z][A-Z0-9_]*)'/g;
const OAUTH_APP_SETTINGS = ['CLIENT_ID', 'CLIENT_SECRET', 'REDIRECT_URI', 'LINK_REDIRECT_URI'];
const CALLBACK_URL = /https?:\/\/[^\s`'"<>)|]*\/auth\/callback\/[^\s`'"<>),|]*/g;

function exampleEnv(): string {
  return readFileSync(join(REPO_ROOT, BACKEND_ENV_EXAMPLE), 'utf8');
}

function assignments(): { name: string; value: string }[] {
  return [...exampleEnv().matchAll(ENV_FILE_KEY)].map(([, name, value]) => ({
    name,
    value: value.replace(/\s+#.*$/, '').trim(),
  }));
}

function backendReadsEnvVars(): Set<string> {
  const config = readFileSync(join(SRC_ROOT, 'config.ts'), 'utf8');
  const read = new Set([...config.matchAll(SCHEMA_KEY)].map((match) => match[1]));
  const sources = readdirSync(SRC_ROOT, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split(sep).join('/'))
    .filter((file) => file.endsWith('.ts') && !/__tests__|test-helpers/.test(file));
  for (const file of sources) {
    const source = readFileSync(join(SRC_ROOT, file), 'utf8');
    for (const match of source.matchAll(PROCESS_ENV_READ)) read.add(match[1]);
    for (const match of source.matchAll(OAUTH_APP_READ)) {
      for (const name of OAUTH_APP_SETTINGS) read.add(`${match[1]}_${name}`);
    }
  }
  return read;
}

describe('backend/.env.example matches the backend', () => {
  test('the scan is live, not a no-op', () => {
    const names = assignments().map((entry) => entry.name);
    expect(names.length).toBeGreaterThan(5);
    expect(names).toContain('HOST');
    expect(backendReadsEnvVars().has('DATABASE_URL')).toBe(true);
    expect(backendReadsEnvVars().has('GITHUB_CLIENT_ID')).toBe(true);
    expect([...exampleEnv().matchAll(CALLBACK_URL)].length).toBeGreaterThan(2);
  });

  test('HOST is a literal address, not a resolvable name', () => {
    const host = assignments().find((entry) => entry.name === 'HOST')?.value;
    expect(host, 'HOST must be an address literal so the bind family is deterministic').toMatch(
      /^(\d{1,3}(\.\d{1,3}){3}|\[?[0-9a-fA-F:]+\]?)$/
    );
  });

  test('it ends with a newline, so a line appended with >> stays its own line', () => {
    expect(exampleEnv().endsWith('\n')).toBe(true);
  });

  test('PROVIDER_ENCRYPTION_KEY ships blank, not as a placeholder that looks configured', () => {
    expect(assignments().find((entry) => entry.name === 'PROVIDER_ENCRYPTION_KEY')?.value).toBe('');
  });

  test('it defines no variable the backend does not read', () => {
    const read = backendReadsEnvVars();
    expect(
      assignments()
        .map((entry) => entry.name)
        .filter((name) => !read.has(name)),
      `${BACKEND_ENV_EXAMPLE} is what a developer copies to .env. A variable nothing reads is ` +
        'indistinguishable from a live setting — and for a secret, it asks them to generate, ' +
        'protect and rotate something with no reader. Delete it here when the reader goes.'
    ).toEqual([]);
  });

  test('it lists every variable in the config schema, set or commented out', () => {
    const config = readFileSync(join(SRC_ROOT, 'config.ts'), 'utf8');
    const listed = new Set(
      [...exampleEnv().matchAll(/^#? ?([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1])
    );
    expect(
      [...config.matchAll(SCHEMA_KEY)].map((match) => match[1]).filter((name) => !listed.has(name)),
      `add these to ${BACKEND_ENV_EXAMPLE}, commented out if they are optional`
    ).toEqual([]);
  });

  describe('startup outside production', () => {
    const encryption = CONFIG.encryption as { providerKey: string | undefined };
    const original = encryption.providerKey;

    afterEach(() => {
      encryption.providerKey = original;
    });

    const warningsFor = (key: string) => {
      encryption.providerKey = key;
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        validateProductionConfig();
        return warn.mock.calls.map((call) => String(call[0]));
      } finally {
        warn.mockRestore();
      }
    };

    test('warns when PROVIDER_ENCRYPTION_KEY is set but is not 64 hex characters', () => {
      expect(warningsFor('your_64_char_hex_encryption_key_here')).toEqual([
        expect.stringContaining('not a 64-character hex string'),
      ]);
    });

    test('stays quiet for a valid key', () => {
      expect(warningsFor('a'.repeat(64))).toEqual([]);
    });
  });

  describe('its OAuth callback URLs', () => {
    let ctx: TestApp;

    beforeAll(async () => {
      ctx = await createTestApp();
    }, SETUP_TIMEOUT_MS);

    const statusFor = async (path: string) => (await ctx.app.request(path)).status;

    test('all resolve to a mounted route, including the commented production block', async () => {
      const urls = [...exampleEnv().matchAll(CALLBACK_URL)].map((match) =>
        match[0].replace(/[.,]+$/, '')
      );
      const dead: string[] = [];
      for (const url of urls) {
        if ((await statusFor(new URL(url).pathname)) === 404) dead.push(url);
      }
      expect(
        dead,
        'these callback URLs name paths the backend does not serve, so a user who registers one ' +
          `gets a 404 after granting consent: ${dead.join(', ')}`
      ).toEqual([]);
    });

    test('a bare /auth/... callback DOES 404 (the probe can tell the difference)', async () => {
      expect(await statusFor('/auth/callback/google')).toBe(404);
      expect(await statusFor('/api/v1/auth/callback/google')).not.toBe(404);
    });
  });
});
