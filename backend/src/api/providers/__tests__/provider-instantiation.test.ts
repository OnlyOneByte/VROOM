import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserProvider } from '../../../db/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { encrypt } from '../../../utils/encryption';
import * as outboundUrl from '../../../utils/outbound-url';
import { getGeoProvider } from '../domains/geo/registry';
import { getLlmProvider } from '../domains/llm/registry';
import { getStorageProviderRegistry } from '../domains/storage/registry';
import { LocalOcrVlmProvider } from '../domains/vlm/local-ocr';
import { builtinVisionRow, getVlmProvider } from '../domains/vlm/registry';

let ctx: TestApp;
let outboundCalls: string[];
const realFetch = globalThis.fetch;

beforeEach(async () => {
  ctx = await createTestApp();
  outboundCalls = [];
  globalThis.fetch = (async (url: string) => {
    outboundCalls.push(String(url));
    return new Response(
      JSON.stringify({
        content: [{ type: 'text', text: 'OK' }],
        choices: [{ message: { content: 'OK' } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as unknown as typeof fetch;
}, SETUP_TIMEOUT_MS);
afterEach(() => {
  globalThis.fetch = realFetch;
  ctx.close();
});

interface StoredRow {
  id: string;
  domain: string;
  providerType: string;
  credentials: Record<string, unknown>;
  config: Record<string, unknown>;
}

async function seed(row: StoredRow): Promise<UserProvider> {
  const credentials = encrypt(JSON.stringify(row.credentials), {
    rowId: row.id,
    userId: ctx.user.id,
    domain: row.domain,
  });
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
    [
      row.id,
      ctx.user.id,
      row.domain,
      row.providerType,
      row.id,
      credentials,
      JSON.stringify(row.config),
    ]
  );
  return {
    id: row.id,
    userId: ctx.user.id,
    domain: row.domain,
    providerType: row.providerType,
    credentials,
    config: row.config,
  } as UserProvider;
}

async function lastErrorCodeOf(id: string): Promise<string | null> {
  const row = (await ctx.sql.get('SELECT last_error_code FROM user_providers WHERE id = ?', [
    id,
  ])) as { last_error_code: string | null };
  return row.last_error_code;
}

const RUNTIME: Record<string, (row: UserProvider) => Promise<unknown>> = {
  storage: (row) => getStorageProviderRegistry().createProviderInstance(row),
  llm: getLlmProvider,
  vlm: getVlmProvider,
  geo: getGeoProvider,
};

const BAD_CONFIG_ROWS: StoredRow[] = [
  {
    id: 'bad-s3',
    domain: 'storage',
    providerType: 's3',
    credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    config: {
      endpoint: 'https://s3.example.com',
      bucket: 'b',
      region: 'r',
      providerRootPath: 'a/../b',
    },
  },
  {
    id: 'bad-llm',
    domain: 'llm',
    providerType: 'anthropic',
    credentials: { apiKey: 'sk-x' },
    config: { model: 'claude', baseUrl: 42 },
  },
  {
    id: 'bad-vlm',
    domain: 'vlm',
    providerType: 'anthropic',
    credentials: { apiKey: 'sk-x' },
    config: { model: 'claude', baseUrl: 42 },
  },
  {
    id: 'bad-geo',
    domain: 'geo',
    providerType: 'nominatim',
    credentials: {},
    config: { baseUrl: 42 },
  },
];

describe('a health check validates stored config the way runtime does', () => {
  test.each(BAD_CONFIG_ROWS.map((row) => [row.domain, row] as const))(
    '%s: a row whose config breaks the schema fails at runtime and on Test, without calling out',
    async (domain, stored) => {
      const row = await seed(stored);
      const runtime = RUNTIME[domain];
      if (!runtime) throw new Error(`no runtime getter for ${domain}`);
      await expect(runtime(row)).rejects.toThrow();

      const res = await ctx.authed('POST', `/api/v1/providers/${stored.id}/test`);
      expect(res.status, await res.clone().text()).toBe(400);
      expect(await lastErrorCodeOf(stored.id)).toBe('config');
      expect(outboundCalls).toEqual([]);
    }
  );

  test.each([
    ['llm', getLlmProvider, /Unsupported LLM provider type/],
    ['vlm', getVlmProvider, /Unsupported VLM provider type/],
  ] as const)(
    '%s: an unregistered provider type gets the same answer from Test as from runtime',
    async (domain, runtime, message) => {
      const row = await seed({
        id: `unknown-${domain}`,
        domain,
        providerType: 'not-a-vendor',
        credentials: { apiKey: 'sk-x' },
        config: { model: 'm' },
      });
      await expect(runtime(row)).rejects.toThrow(message);

      const res = await ctx.authed('POST', `/api/v1/providers/${row.id}/test`);
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(message);
      expect(await lastErrorCodeOf(row.id)).toBe('config');
      expect(outboundCalls).toEqual([]);
    }
  );

  test('a valid row still reads as Connected on Test', async () => {
    await seed({
      id: 'good-llm',
      domain: 'llm',
      providerType: 'anthropic',
      credentials: { apiKey: 'sk-x' },
      config: { model: 'claude', legacy: true },
    });
    const res = await ctx.authed('POST', '/api/v1/providers/good-llm/test');
    expect((await json<DataEnvelope<unknown>>(res)).data).toEqual({
      ok: true,
      message: 'Connected',
    });
  });
});

describe('the built-in text reader goes through the shared path', () => {
  test('it is created without reading the outbound policy', async () => {
    const policy = spyOn(outboundUrl, 'privateEndpointPolicyFor');
    try {
      expect(await getVlmProvider(builtinVisionRow(ctx.user.id))).toBeInstanceOf(
        LocalOcrVlmProvider
      );
      expect(policy).not.toHaveBeenCalled();
    } finally {
      policy.mockRestore();
    }
  });
});

const PROVIDERS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHARED_PATH = 'instantiate.ts';
const DESCRIPTOR_CREATE = /(?:descriptor|\]|_PROVIDERS(?:\[[^\]]+\])?)\s*\.create\(/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

describe('one instantiation path', () => {
  test('only the shared path calls a provider descriptor create', () => {
    const callers = sourceFiles(PROVIDERS_DIR)
      .filter((path) => DESCRIPTOR_CREATE.test(readFileSync(path, 'utf8')))
      .map((path) => relative(PROVIDERS_DIR, path));
    expect(callers).toEqual([SHARED_PATH]);
  });
});
