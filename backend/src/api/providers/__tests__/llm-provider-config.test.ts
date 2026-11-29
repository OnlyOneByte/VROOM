import { beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

interface ProviderResponse {
  id: string;
  domain: string;
  providerType: string;
  displayName: string;
  status: string;
  config: Record<string, unknown>;
  lastSyncAt: string | null;
  createdAt: string | null;
}

function llmBody(over: Record<string, unknown> = {}) {
  return {
    domain: 'llm',
    providerType: 'openai-compatible',
    displayName: 'My Assistant LLM',
    credentials: { apiKey: 'sk-super-secret-llm-key-123' },
    config: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' },
    ...over,
  };
}

async function rawCredentials(id: string): Promise<string | null> {
  const row = (await ctx.sql.get('SELECT credentials FROM user_providers WHERE id = ?', [id])) as {
    credentials: string;
  } | null;
  return row?.credentials ?? null;
}

describe('POST /api/v1/providers — LLM domain', () => {
  test('creates an llm provider (201), api key ENCRYPTED at rest + STRIPPED from the response', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', llmBody());
    expect(res.status).toBe(201);
    const data = (await json<DataEnvelope<ProviderResponse>>(res)).data;

    expect(data.domain).toBe('llm');
    expect(data.providerType).toBe('openai-compatible');
    expect(data.config).toEqual({ model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' });
    expect(JSON.stringify(data)).not.toContain('sk-super-secret-llm-key-123');
    expect((data as unknown as Record<string, unknown>).credentials).toBeUndefined();

    const stored = await rawCredentials(data.id);
    expect(stored).toBeTruthy();
    expect(stored).not.toContain('sk-super-secret-llm-key-123');
    expect(stored).not.toBe(JSON.stringify({ apiKey: 'sk-super-secret-llm-key-123' }));
  });

  test('rejects an llm create with NO model (400, nothing persisted)', async () => {
    const res = await ctx.authed(
      'POST',
      '/api/v1/providers',
      llmBody({ config: { baseUrl: 'https://x/v1' } })
    );
    expect(res.status).toBe(400);
    const list = await ctx.authed('GET', '/api/v1/providers?domain=llm');
    expect((await json<DataEnvelope<ProviderResponse[]>>(list)).data).toHaveLength(0);
  });

  test('rejects a hosted llm create with NO api key (400)', async () => {
    const res = await ctx.authed(
      'POST',
      '/api/v1/providers',
      llmBody({ providerType: 'openrouter', credentials: {} })
    );
    expect(res.status).toBe(400);
  });

  test('rejects an openai-compatible / ollama llm create with NO baseUrl (400)', async () => {
    const res = await ctx.authed(
      'POST',
      '/api/v1/providers',
      llmBody({ config: { model: 'gpt-4o' } })
    );
    expect(res.status).toBe(400);
  });

  test('validation messages name the LLM domain, not VLM', async () => {
    const noModel = await ctx.authed(
      'POST',
      '/api/v1/providers',
      llmBody({ config: { baseUrl: 'https://x/v1' } })
    );
    const noBaseUrl = await ctx.authed(
      'POST',
      '/api/v1/providers',
      llmBody({ config: { model: 'gpt-4o' } })
    );
    const noKey = await ctx.authed(
      'POST',
      '/api/v1/providers',
      llmBody({ providerType: 'openrouter', credentials: {} })
    );
    const bodies = [await noModel.text(), await noBaseUrl.text(), await noKey.text()];
    expect(bodies[0]).toContain('LLM config must include a model name');
    expect(bodies[1]).toContain('Self-hosted or OpenAI-compatible LLM requires a base URL');
    expect(bodies[2]).toContain('LLM provider requires an API key');
    for (const b of bodies) expect(b).not.toContain('VLM');
  });

  test('allows an ollama (self-hosted, KEYLESS) llm provider — the local assistant path', async () => {
    const res = await ctx.authed(
      'POST',
      '/api/v1/providers',
      llmBody({
        providerType: 'ollama',
        credentials: {},
        config: { model: 'llama3.1', baseUrl: 'http://localhost:11434/v1' },
      })
    );
    expect(res.status).toBe(201);
    expect((await json<DataEnvelope<ProviderResponse>>(res)).data.providerType).toBe('ollama');
  });

  test('rejects a domain↔type mismatch: a model type in a non-model domain (400)', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', llmBody({ domain: 'storage' }));
    expect(res.status).toBe(400);
  });

  test('rejects a domain↔type mismatch: a storage type in the llm domain (400)', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'llm',
      providerType: 's3',
      displayName: 'wrong',
      credentials: { accessKeyId: 'k', secretAccessKey: 's' },
      config: { endpoint: 'https://s3', bucket: 'b', region: 'us-east-1' },
    });
    expect(res.status).toBe(400);
  });

  test('an llm and a vlm provider with the SAME provider type coexist (independent domains)', async () => {
    const llm = await ctx.authed(
      'POST',
      '/api/v1/providers',
      llmBody({ providerType: 'anthropic' })
    );
    expect(llm.status).toBe(201);
    const vlm = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'vlm',
      providerType: 'anthropic',
      displayName: 'My VLM',
      credentials: { apiKey: 'sk-vlm-key' },
      config: { model: 'claude-3-5-sonnet-latest' },
    });
    expect(vlm.status).toBe(201);
    const llmList = await json<DataEnvelope<ProviderResponse[]>>(
      await ctx.authed('GET', '/api/v1/providers?domain=llm')
    );
    const vlmList = await json<DataEnvelope<ProviderResponse[]>>(
      await ctx.authed('GET', '/api/v1/providers?domain=vlm')
    );
    expect(llmList.data).toHaveLength(1);
    expect(llmList.data[0]?.domain).toBe('llm');
    expect(vlmList.data).toHaveLength(1);
    expect(vlmList.data[0]?.domain).toBe('vlm');
  });
});

describe('PUT /api/v1/providers/:id — LLM domain', () => {
  async function createLlm(over: Record<string, unknown> = {}): Promise<string> {
    const res = await ctx.authed('POST', '/api/v1/providers', llmBody(over));
    expect(res.status).toBe(201);
    return (await json<DataEnvelope<ProviderResponse>>(res)).data.id;
  }

  test('a config-only update (change the model) succeeds WITHOUT re-sending the api key', async () => {
    const id = await createLlm();
    const res = await ctx.authed('PUT', `/api/v1/providers/${id}`, {
      config: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
    });
    expect(res.status).toBe(200);
    expect((await json<DataEnvelope<ProviderResponse>>(res)).data.config).toEqual({
      model: 'gpt-4o-mini',
      baseUrl: 'https://api.openai.com/v1',
    });
  });

  test('a config update that drops the model is rejected (400) — no bricked row', async () => {
    const id = await createLlm();
    const res = await ctx.authed('PUT', `/api/v1/providers/${id}`, {
      config: { baseUrl: 'https://api.openai.com/v1' },
    });
    expect(res.status).toBe(400);
  });

  test('PUT validation messages name the LLM domain', async () => {
    const id = await createLlm();
    const res = await ctx.authed('PUT', `/api/v1/providers/${id}`, { config: { baseUrl: 'x' } });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('LLM config must include a model name');
  });

  test('a credentials update that drops the key on a hosted type is rejected (400)', async () => {
    const id = await createLlm({ providerType: 'openrouter' });
    const res = await ctx.authed('PUT', `/api/v1/providers/${id}`, { credentials: {} });
    expect(res.status).toBe(400);
  });

  test('a credentials update re-encrypts the new key (absent from the raw row as plaintext)', async () => {
    const id = await createLlm();
    const res = await ctx.authed('PUT', `/api/v1/providers/${id}`, {
      credentials: { apiKey: 'sk-rotated-llm-999' },
    });
    expect(res.status).toBe(200);
    const stored = await rawCredentials(id);
    expect(stored).toBeTruthy();
    expect(stored).not.toContain('sk-rotated-llm-999');
  });
});
