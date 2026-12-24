import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { CONFIG } from '../../../config';
import type { UserProvider } from '../../../db/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { usePrivateProviderEndpoints } from '../../../test-helpers/outbound';
import { encrypt } from '../../../utils/encryption';
import { getLlmProvider } from '../domains/llm/registry';
import { getVlmProvider } from '../domains/vlm/registry';
import type { HealthResult } from '../provider-status';

const SAVED_TOKEN = 'proxy-token';

let ctx: TestApp;
let proxy: ReturnType<typeof Bun.serve>;
let authorizations: (string | null)[];

usePrivateProviderEndpoints({ block: false, allow: 'allow', lockedBy: null });

const admins = CONFIG as { adminEmails: string[] };
let previousAdmins: string[];
beforeAll(() => {
  previousAdmins = admins.adminEmails;
  admins.adminEmails = [];
});
afterAll(() => {
  admins.adminEmails = previousAdmins;
});

beforeEach(async () => {
  ctx = await createTestApp();
  authorizations = [];
  proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const authorization = req.headers.get('authorization');
      authorizations.push(authorization);
      if (authorization !== `Bearer ${SAVED_TOKEN}`) {
        return Response.json({ error: 'missing bearer token' }, { status: 401 });
      }
      return Response.json({ choices: [{ message: { content: '{"total":"1.00"}' } }] });
    },
  });
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  proxy.stop(true);
  ctx.close();
});

async function seedOllama(domain: 'llm' | 'vlm', apiKey: string): Promise<UserProvider> {
  const id = `ollama-${domain}`;
  const config = { model: 'llama3.1', baseUrl: `http://127.0.0.1:${proxy.port}/v1` };
  const credentials = encrypt(JSON.stringify({ apiKey }), {
    rowId: id,
    userId: ctx.user.id,
    domain,
  });
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
     VALUES (?, ?, ?, 'ollama', 'Ollama', ?, ?, 'active')`,
    [id, ctx.user.id, domain, credentials, JSON.stringify(config)]
  );
  return {
    id,
    userId: ctx.user.id,
    domain,
    providerType: 'ollama',
    credentials,
    config,
  } as UserProvider;
}

async function testConnection(id: string): Promise<HealthResult> {
  const res = await ctx.authed('POST', `/api/v1/providers/${id}/test`);
  return (await json<DataEnvelope<HealthResult>>(res)).data;
}

const RUNTIME_CALL = {
  llm: async (row: UserProvider) =>
    (await getLlmProvider(row)).chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
  vlm: async (row: UserProvider) =>
    (await getVlmProvider(row)).extractReceipt({ data: Buffer.from('x'), mimeType: 'image/png' }),
};

describe('a saved Ollama bearer token keeps reaching a token-protected endpoint', () => {
  test.each(['llm', 'vlm'] as const)(
    '%s: runtime and Test both send the saved token',
    async (domain) => {
      const row = await seedOllama(domain, SAVED_TOKEN);

      await RUNTIME_CALL[domain](row);
      expect(authorizations).toEqual([`Bearer ${SAVED_TOKEN}`]);

      expect(await testConnection(row.id)).toMatchObject({ ok: true });
      expect(authorizations).toEqual([`Bearer ${SAVED_TOKEN}`, `Bearer ${SAVED_TOKEN}`]);
    }
  );

  test.each(['llm', 'vlm'] as const)(
    '%s: a wrong saved token is refused by the endpoint on both paths',
    async (domain) => {
      const row = await seedOllama(domain, 'stale-token');

      await expect(RUNTIME_CALL[domain](row)).rejects.toThrow();
      expect(await testConnection(row.id)).toMatchObject({ ok: false, code: 'auth' });
      expect(authorizations).toEqual(['Bearer stale-token', 'Bearer stale-token']);
    }
  );
});
