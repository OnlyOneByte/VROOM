import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CONFIG } from '../../../config';
import type { UserProvider } from '../../../db/schema';
import { ValidationError } from '../../../errors';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import * as encryption from '../../../utils/encryption';
import { encrypt } from '../../../utils/encryption';
import * as outboundUrl from '../../../utils/outbound-url';
import { EndpointNotAllowedError, outboundResolver } from '../../../utils/outbound-url';
import { googleAuthProvider } from '../../auth/providers/google';
import { getProvider, SIGN_IN_PROVIDERS, SIGN_IN_REGISTRY } from '../../auth/providers/registry';
import type { Capability } from '../descriptor';
import { NominatimGeoProvider } from '../domains/geo/nominatim';
import { GEO_PROVIDERS, getGeoProvider } from '../domains/geo/registry';
import { AnthropicLlmProvider } from '../domains/llm/anthropic';
import { getLlmProvider, LLM_PROVIDERS } from '../domains/llm/registry';
import { getStorageProviderRegistry, STORAGE_PROVIDERS } from '../domains/storage/registry';
import { S3CompatProvider } from '../domains/storage/s3-compat-provider';
import { AnthropicVlmProvider } from '../domains/vlm/anthropic';
import { LocalOcrVlmProvider } from '../domains/vlm/local-ocr';
import { builtinVisionRow, getVlmProvider, VISION_PROVIDERS } from '../domains/vlm/registry';
import {
  type ProviderRow,
  UnreadableCredentialsError,
  UnsupportedProviderError,
} from '../instantiate';
import { checkProviderHealth, type HealthResult } from '../provider-status';
import { type KindHealthCheck, PROVIDER_REGISTRIES } from '../registries';

let ctx: TestApp;
let outboundCalls: string[];
const realFetch = globalThis.fetch;
const realLookup = outboundResolver.lookup;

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
  outboundResolver.lookup = realLookup;
  ctx.close();
});

interface StoredRow {
  id: string;
  domain: string;
  providerType: string;
  credentials: Record<string, unknown> | string;
  config: Record<string, unknown>;
}

async function seed(row: StoredRow): Promise<UserProvider> {
  const credentials =
    typeof row.credentials === 'string'
      ? row.credentials
      : encrypt(JSON.stringify(row.credentials), {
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

async function statusOf(id: string): Promise<{ status: string; last_error_code: string | null }> {
  return (await ctx.sql.get('SELECT status, last_error_code FROM user_providers WHERE id = ?', [
    id,
  ])) as { status: string; last_error_code: string | null };
}

async function testConnection(id: string): Promise<Response> {
  return ctx.authed('POST', `/api/v1/providers/${id}/test`);
}

async function rejectionOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => undefined,
    (error: unknown) => error
  );
}

const RUNTIME: Record<string, (row: UserProvider) => Promise<unknown>> = {
  storage: (row) => getStorageProviderRegistry().createProviderInstance(row),
  llm: getLlmProvider,
  vlm: getVlmProvider,
  geo: getGeoProvider,
};

const FACTORY: Record<string, { create: (input: never) => unknown }> = {
  storage: STORAGE_PROVIDERS.s3,
  llm: LLM_PROVIDERS.anthropic,
  vlm: VISION_PROVIDERS.anthropic,
  geo: GEO_PROVIDERS.nominatim,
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
    '%s: a row whose config breaks the schema is rejected by runtime and Test with the same error, before the factory runs',
    async (domain, stored) => {
      const row = await seed(stored);
      const runtime = RUNTIME[domain];
      const factory = FACTORY[domain];
      if (!runtime || !factory) throw new Error(`no runtime getter for ${domain}`);
      const create = spyOn(factory, 'create');
      try {
        const refusal = await rejectionOf(runtime(row));
        expect(refusal).toBeInstanceOf(ValidationError);

        const res = await testConnection(stored.id);
        expect(res.status).toBe(400);
        expect(await res.text()).toContain((refusal as Error).message);
        expect((await statusOf(stored.id)).last_error_code).toBe('config');
        expect(create).not.toHaveBeenCalled();
        expect(outboundCalls).toEqual([]);
      } finally {
        create.mockRestore();
      }
    }
  );

  test.each([
    ['llm', getLlmProvider, /Unsupported LLM provider type/],
    ['vlm', getVlmProvider, /Unsupported VLM provider type/],
  ] as const)(
    '%s: an unregistered provider type is refused at runtime and still reads as a failed check on Test',
    async (domain, runtime, message) => {
      const row = await seed({
        id: `unknown-${domain}`,
        domain,
        providerType: 'not-a-vendor',
        credentials: { apiKey: 'sk-x' },
        config: { model: 'm' },
      });
      await expect(runtime(row)).rejects.toThrow(message);

      const res = await testConnection(row.id);
      expect(res.status).toBe(200);
      expect((await json<DataEnvelope<HealthResult>>(res)).data).toMatchObject({
        ok: false,
        code: 'config',
      });
      expect((await statusOf(row.id)).last_error_code).toBe('config');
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
    const res = await testConnection('good-llm');
    expect((await json<DataEnvelope<unknown>>(res)).data).toEqual({
      ok: true,
      message: 'Connected',
    });
  });
});

describe('the shared path runs decrypt, outbound policy, validation, then create', () => {
  test('unreadable credentials stop a row before the policy is read or the config is looked at', async () => {
    const row = await seed({ ...(BAD_CONFIG_ROWS[0] as StoredRow), credentials: 'garbage' });
    const policy = spyOn(outboundUrl, 'privateEndpointPolicyFor');
    const create = spyOn(STORAGE_PROVIDERS.s3, 'create');
    try {
      expect(
        await rejectionOf(getStorageProviderRegistry().createProviderInstance(row))
      ).toBeInstanceOf(UnreadableCredentialsError);
      expect(policy).not.toHaveBeenCalled();

      const res = await testConnection(row.id);
      expect(res.status).toBe(200);
      expect((await json<DataEnvelope<HealthResult>>(res)).data).toMatchObject({
        ok: false,
        code: 'auth',
      });
      expect(await statusOf(row.id)).toMatchObject({ status: 'needs_reauth' });
      expect(policy).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally {
      policy.mockRestore();
      create.mockRestore();
    }
  });

  test('a decrypted blob that is not JSON is refused without echoing its plaintext', async () => {
    const row = await seed({ ...(BAD_CONFIG_ROWS[0] as StoredRow), id: 'not-json' });
    row.credentials = encrypt('plaintextsecret', {
      rowId: row.id,
      userId: ctx.user.id,
      domain: row.domain,
    });
    const refusal = await rejectionOf(getStorageProviderRegistry().createProviderInstance(row));
    expect(refusal).toBeInstanceOf(UnreadableCredentialsError);
    expect(String((refusal as Error).message)).not.toContain('plaintextsecret');
  });

  test('readable credentials go on to one policy read, and a bad config never reaches create', async () => {
    const row = await seed(BAD_CONFIG_ROWS[0] as StoredRow);
    const policy = spyOn(outboundUrl, 'privateEndpointPolicyFor');
    const create = spyOn(STORAGE_PROVIDERS.s3, 'create');
    try {
      await expect(getStorageProviderRegistry().createProviderInstance(row)).rejects.toThrow(
        'Path traversal not allowed'
      );
      expect(policy).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
    } finally {
      policy.mockRestore();
      create.mockRestore();
    }
  });

  test('a credentialed Test reads the stored secret once and the policy once', async () => {
    await seed({
      id: 'once-llm',
      domain: 'llm',
      providerType: 'anthropic',
      credentials: { apiKey: 'sk-x' },
      config: { model: 'claude' },
    });
    const decrypt = spyOn(encryption, 'decrypt');
    const policy = spyOn(outboundUrl, 'privateEndpointPolicyFor');
    try {
      const res = await testConnection('once-llm');
      expect((await json<DataEnvelope<HealthResult>>(res)).data.ok).toBe(true);
      expect(decrypt).toHaveBeenCalledTimes(1);
      expect(policy).toHaveBeenCalledTimes(1);
    } finally {
      decrypt.mockRestore();
      policy.mockRestore();
    }
  });

  test('a geocoder with no secrets ignores an unreadable stored blob on Test as at runtime', async () => {
    const row = await seed({
      id: 'geo-blob',
      domain: 'geo',
      providerType: 'nominatim',
      credentials: 'garbage',
      config: { baseUrl: 'https://nominatim.example.com' },
    });
    const decrypt = spyOn(encryption, 'decrypt');
    try {
      expect((await getGeoProvider(row)).attribution).toContain('OpenStreetMap');
      const result = await checkProviderHealth(row);
      expect(result.code).not.toBe('auth');
      expect(outboundCalls).toHaveLength(1);
      expect(decrypt).not.toHaveBeenCalled();
    } finally {
      decrypt.mockRestore();
    }
  });

  test('a refused model URL is explained with one DNS lookup, at runtime and on Test', async () => {
    const lookups: string[] = [];
    outboundResolver.lookup = async (host: string) => {
      lookups.push(host);
      return ['93.184.216.34'];
    };
    const admins = CONFIG as { adminEmails: string[] };
    const before = admins.adminEmails;
    admins.adminEmails = ['someone-else@example.com'];
    try {
      const row = await seed({
        id: 'plain-http-llm',
        domain: 'llm',
        providerType: 'openai-compatible',
        credentials: { apiKey: 'sk-x' },
        config: { model: 'm', baseUrl: 'http://models.example.test/v1' },
      });
      expect(await rejectionOf(getLlmProvider(row))).toBeInstanceOf(EndpointNotAllowedError);
      expect(lookups).toEqual(['models.example.test']);

      lookups.length = 0;
      expect((await testConnection(row.id)).status).toBe(400);
      expect(lookups).toEqual(['models.example.test']);
      expect((await statusOf(row.id)).last_error_code).toBe('endpoint');
      expect(outboundCalls).toEqual([]);
    } finally {
      admins.adminEmails = before;
    }
  });
});

describe('every kind with stored rows instantiates and health-checks through its registry', () => {
  const ROW_KINDS: Capability[] = ['storage', 'ai.llm', 'ai.vision', 'geo'];

  test('the kinds with user rows, and only those plus sign-in, can instantiate', () => {
    const instantiable = (Object.keys(PROVIDER_REGISTRIES) as Capability[]).filter(
      (capability) => PROVIDER_REGISTRIES[capability].instantiate
    );
    expect(instantiable.sort()).toEqual([...ROW_KINDS, 'auth' as const].sort());
    for (const capability of ROW_KINDS) {
      expect(PROVIDER_REGISTRIES[capability].healthCheck, capability).toBeDefined();
    }
    expect(PROVIDER_REGISTRIES.auth.healthCheck).toBeUndefined();
  });

  test.each([
    ['storage', 'storage'],
    ['ai.llm', 'llm'],
    ['ai.vision', 'vlm'],
    ['geo', 'geo'],
    ['auth', 'auth'],
  ] as const)(
    '%s: an unregistered type is refused by instantiate(row)',
    async (capability, domain) => {
      const instantiate = PROVIDER_REGISTRIES[capability].instantiate;
      if (!instantiate) throw new Error(`${capability} cannot instantiate`);
      const refusal = await rejectionOf(
        Promise.resolve().then(() =>
          instantiate({
            id: 'r',
            userId: ctx.user.id,
            domain,
            providerType: 'not-a-vendor',
            credentials: '',
            config: {},
          })
        )
      );
      expect(refusal).toBeInstanceOf(UnsupportedProviderError);
    }
  );

  test('sign-in instantiates from server settings without reading stored secrets or the policy', async () => {
    const instantiate = PROVIDER_REGISTRIES.auth.instantiate;
    if (!instantiate) throw new Error('auth cannot instantiate');
    const decrypt = spyOn(encryption, 'decrypt');
    const policy = spyOn(outboundUrl, 'privateEndpointPolicyFor');
    try {
      const provider = instantiate({
        id: 'a-login',
        userId: ctx.user.id,
        domain: 'auth',
        providerType: 'google',
        credentials: 'garbage',
        config: { clientId: 'from-a-row', accountEmail: 'me@example.com' },
      });
      expect(provider).toBe(getProvider('google'));
      expect(decrypt).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
    } finally {
      decrypt.mockRestore();
      policy.mockRestore();
    }
  });

  test('Test dispatches to the health check registered on the kind', async () => {
    const row = await seed({
      id: 'geo-hook',
      domain: 'geo',
      providerType: 'nominatim',
      credentials: {},
      config: { baseUrl: 'https://nominatim.example.com' },
    });
    const kind = PROVIDER_REGISTRIES.geo as { healthCheck?: KindHealthCheck };
    const registered = kind.healthCheck;
    const seen: string[] = [];
    kind.healthCheck = {
      run: async (checked) => {
        seen.push(checked.id);
        return 'busy';
      },
    };
    try {
      expect(await checkProviderHealth(row)).toMatchObject({ ok: false, code: 'busy' });
      expect(seen).toEqual(['geo-hook']);
      kind.healthCheck = undefined;
      expect(await checkProviderHealth(row)).toMatchObject({ ok: false, code: 'config' });
      expect(outboundCalls).toEqual([]);
    } finally {
      kind.healthCheck = registered;
    }
  });
});

const VALID_ROWS = [
  [
    'storage',
    {
      id: 'ok-s3',
      domain: 'storage',
      providerType: 's3',
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
      config: { endpoint: 'https://s3.example.com', bucket: 'b', region: 'r' },
    },
    STORAGE_PROVIDERS.s3,
    S3CompatProvider,
  ],
  [
    'ai.llm',
    {
      id: 'ok-llm',
      domain: 'llm',
      providerType: 'anthropic',
      credentials: { apiKey: 'sk-x' },
      config: { model: 'claude' },
    },
    LLM_PROVIDERS.anthropic,
    AnthropicLlmProvider,
  ],
  [
    'ai.vision',
    {
      id: 'ok-vlm',
      domain: 'vlm',
      providerType: 'anthropic',
      credentials: { apiKey: 'sk-x' },
      config: { model: 'claude' },
    },
    VISION_PROVIDERS.anthropic,
    AnthropicVlmProvider,
  ],
  [
    'geo',
    {
      id: 'ok-geo',
      domain: 'geo',
      providerType: 'nominatim',
      credentials: {},
      config: { baseUrl: 'https://nominatim.example.com' },
    },
    GEO_PROVIDERS.nominatim,
    NominatimGeoProvider,
  ],
] as const;

describe('instantiate(row) builds a live provider from a valid row of each kind', () => {
  test.each(VALID_ROWS)(
    '%s: the registry hook runs the factory once and returns its provider',
    async (capability, stored, factory, adapter) => {
      const instantiate = PROVIDER_REGISTRIES[capability].instantiate;
      if (!instantiate) throw new Error(`${capability} cannot instantiate`);
      const row = await seed(stored);
      const create = spyOn(factory as { create: (input: never) => unknown }, 'create');
      try {
        const provider = await instantiate(row);
        expect(provider).toBeInstanceOf(adapter);
        expect(create).toHaveBeenCalledTimes(1);
        expect(create.mock.results[0]?.value).toBe(provider);
      } finally {
        create.mockRestore();
      }
    }
  );

  test('auth: the registry hook builds the sign-in provider named by the row', () => {
    const instantiate = PROVIDER_REGISTRIES.auth.instantiate;
    if (!instantiate) throw new Error('auth cannot instantiate');
    const create = spyOn(SIGN_IN_PROVIDERS.google as { create: () => unknown }, 'create');
    try {
      const provider = instantiate({
        id: 'google',
        userId: '',
        domain: 'auth',
        providerType: 'google',
        credentials: '',
        config: {},
      });
      expect(provider).toBe(googleAuthProvider);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      create.mockRestore();
    }
  });
});

describe('the auth kind instantiates through the shared path', () => {
  const TEST_ID = 'shared-path-sign-in';
  const table = SIGN_IN_PROVIDERS as Record<string, unknown>;

  function withSignIn(overrides: Record<string, unknown>): { create: ReturnType<typeof spyOn> } {
    const descriptor = {
      ...SIGN_IN_PROVIDERS.google,
      availability: () => 'available',
      create: () => googleAuthProvider,
      ...overrides,
    };
    table[TEST_ID] = descriptor;
    return { create: spyOn(descriptor, 'create') };
  }

  function signInRow(providerType: string): ProviderRow {
    return {
      id: providerType,
      userId: '',
      domain: 'auth',
      providerType,
      credentials: '',
      config: {},
    };
  }

  afterEach(() => {
    delete table[TEST_ID];
  });

  test('the auth kind registers the shared sign-in instantiation', () => {
    expect(PROVIDER_REGISTRIES.auth).toBe(SIGN_IN_REGISTRY);
  });

  test('a valid sign-in row is created through the shared factory call', () => {
    const { create } = withSignIn({});
    expect(SIGN_IN_REGISTRY.instantiate(signInRow(TEST_ID))).toBe(googleAuthProvider);
    expect(create).toHaveBeenCalledTimes(1);
  });

  test('a config that fails the schema is refused before create', () => {
    const message = 'sign-in needs an issuer';
    const { create } = withSignIn({
      config: { schema: z.strictObject({ issuer: z.string({ error: message }) }), fields: [] },
    });
    expect(() => SIGN_IN_REGISTRY.instantiate(signInRow(TEST_ID))).toThrow(message);
    expect(create).not.toHaveBeenCalled();
  });

  test('a descriptor that would need the owner policy or stored secrets is refused', () => {
    const decrypt = spyOn(encryption, 'decrypt');
    const { create } = withSignIn({ scope: 'user', secrets: [{ key: 'k', label: 'K' }] });
    try {
      expect(() => SIGN_IN_REGISTRY.instantiate(signInRow(TEST_ID))).toThrow(
        UnsupportedProviderError
      );
      expect(create).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
    } finally {
      decrypt.mockRestore();
    }
  });

  test('an unknown or inherited id is refused as unsupported', () => {
    expect(() => SIGN_IN_REGISTRY.instantiate(signInRow('not-a-sign-in'))).toThrow(
      UnsupportedProviderError
    );
    expect(() => SIGN_IN_REGISTRY.instantiate(signInRow('toString'))).toThrow(
      UnsupportedProviderError
    );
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

const API_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHARED_PATH = 'providers/instantiate.ts';
const SIGN_IN_GETTERS = 'auth/providers/registry.ts';
const BACKUP_ORCHESTRATOR = 'sync/backup-orchestrator.ts';
const DESCRIPTOR_CREATE = /(?:descriptor\w*|\]|_PROVIDERS(?:\[[^\]]+\])?|\))\s*\??\.create\(/;
const CREDENTIAL_DECRYPT = /\bdecrypt\(/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

function filesMatching(pattern: RegExp): string[] {
  return sourceFiles(API_DIR)
    .filter((path) => pattern.test(readFileSync(path, 'utf8')))
    .map((path) => relative(API_DIR, path));
}

describe('one instantiation path', () => {
  test('the scan covers sign-in and backup', () => {
    const scanned = sourceFiles(API_DIR).map((path) => relative(API_DIR, path));
    expect(scanned).toContain(SIGN_IN_GETTERS);
    expect(scanned).toContain(BACKUP_ORCHESTRATOR);
  });

  test('only the shared path calls a provider descriptor create', () => {
    expect(filesMatching(DESCRIPTOR_CREATE)).toEqual([SHARED_PATH]);
  });

  test('only the shared path decrypts stored provider credentials', () => {
    expect(filesMatching(CREDENTIAL_DECRYPT)).toEqual([SHARED_PATH]);
  });
});
