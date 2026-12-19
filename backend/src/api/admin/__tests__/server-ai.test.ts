import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import * as schema from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { serverAiCountsSettled, usageMonth } from '../../providers/resolve';

const SERVER_KEY = 'sk-server-key-for-everyone';
const OWN_KEY = 'sk-member-own-key';
const SETTINGS = '/api/v1/admin/server-settings';
const serverAiConfig = CONFIG.serverAi as { allowed: boolean };

let ctx: TestApp;
let member: RequestFn;
let memberId: string;
let sentKeys: string[];
const realFetch = globalThis.fetch;

function stubModel(): void {
  sentKeys = [];
  globalThis.fetch = (async (_url: string, init?: { headers?: Record<string, string> }) => {
    sentKeys.push(new Headers(init?.headers).get('Authorization') ?? '');
    return Response.json({ choices: [{ message: { content: 'Hello from the model.' } }] });
  }) as unknown as typeof fetch;
}

async function addLlmProvider(send: RequestFn, apiKey: string): Promise<string> {
  const res = await send('POST', '/api/v1/providers', {
    domain: 'llm',
    providerType: 'openai-compatible',
    displayName: 'Assistant',
    credentials: { apiKey },
    config: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await json<DataEnvelope<{ id: string }>>(res)).data.id;
}

async function offerServerLlm(change: Record<string, unknown> = {}): Promise<Response> {
  const llmProviderId = await addLlmProvider(ctx.authed, SERVER_KEY);
  return ctx.authed('PUT', `${SETTINGS}/ai`, { llmProviderId, ...change });
}

const chat = (send: RequestFn) => send('POST', '/api/v1/assistant/chat', { message: 'hi' });

async function usage(userId: string): Promise<number> {
  await serverAiCountsSettled();
  const row = await ctx.sql.get<{ requests: number }>(
    'SELECT requests FROM server_ai_usage WHERE user_id = ? AND month = ?',
    [userId, usageMonth()]
  );
  return Number(row?.requests ?? 0);
}

beforeEach(async () => {
  ctx = await createTestApp();
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  memberId = `${ctx.user.id}-member`;
  await appContext()
    .asyncDb.insert(schema.users)
    .values({ id: memberId, email: `${memberId}@example.com`, displayName: 'Member' });
  await assignServerRole(appContext().asyncDb, memberId, 'member');
  member = (await requestAs(ctx, memberId)).request;
  stubModel();
}, SETUP_TIMEOUT_MS);

afterEach(async () => {
  await serverAiCountsSettled();
  globalThis.fetch = realFetch;
  serverAiConfig.allowed = true;
  ctx.close();
});

describe('server AI provider fallback', () => {
  test('without a server provider, an account with none still gets the no-provider error', async () => {
    const res = await chat(member);
    expect(res.status).toBe(400);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe('NO_PROVIDER');
  });

  test('an account with no provider of its own uses the server provider and is counted', async () => {
    expect((await offerServerLlm()).status).toBe(200);

    const res = await chat(member);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(sentKeys).toEqual([`Bearer ${SERVER_KEY}`]);
    expect(await res.text()).not.toContain(SERVER_KEY);
    expect(await usage(memberId)).toBe(1);
  });

  test("the account's own provider wins and does not count against the cap", async () => {
    await offerServerLlm();
    await addLlmProvider(member, OWN_KEY);

    expect((await chat(member)).status).toBe(200);
    expect(sentKeys).toEqual([`Bearer ${OWN_KEY}`]);
    expect(await usage(memberId)).toBe(0);
  });

  test('at the monthly cap the account gets a clear limit message', async () => {
    await offerServerLlm({ monthlyCap: 1 });

    expect((await chat(member)).status).toBe(200);
    await serverAiCountsSettled();
    const res = await chat(member);
    expect(res.status).toBe(429);
    const body = await json<{ error: { code: string; message: string } }>(res);
    expect(body.error.code).toBe('SERVER_AI_LIMIT');
    expect(body.error.message).toContain('Add your own AI provider');
    expect(sentKeys).toHaveLength(1);
  });

  test('the server provider is used for receipt scans too, ahead of the built-in reader', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'vlm',
      providerType: 'openai-compatible',
      displayName: 'Receipts',
      credentials: { apiKey: SERVER_KEY },
      config: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
    });
    const visionProviderId = (await json<DataEnvelope<{ id: string }>>(res)).data.id;
    expect((await ctx.authed('PUT', `${SETTINGS}/ai`, { visionProviderId })).status).toBe(200);
    globalThis.fetch = (async (_url: string, init?: { headers?: Record<string, string> }) => {
      sentKeys.push(new Headers(init?.headers).get('Authorization') ?? '');
      return Response.json({ choices: [{ message: { content: '{"amount": 12.5}' } }] });
    }) as unknown as typeof fetch;

    const form = new FormData();
    form.append('image', new File([new Uint8Array([1, 2, 3])], 'r.png', { type: 'image/png' }));
    const { cookie } = await requestAs(ctx, memberId);
    const scan = await ctx.app.request('/api/v1/receipts/parse', {
      method: 'POST',
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
      body: form,
    });
    expect(scan.status, await scan.clone().text()).toBe(200);
    expect(sentKeys).toEqual([`Bearer ${SERVER_KEY}`]);
    expect(await usage(memberId)).toBe(1);
  });

  test("a rejected server key tells the account it is the server's provider, not theirs", async () => {
    await offerServerLlm();
    globalThis.fetch = (async () =>
      new Response('bad key', { status: 401 })) as unknown as typeof fetch;

    const res = await chat(member);
    expect(res.status).toBe(502);
    const { message } = (await json<{ error: { message: string } }>(res)).error;
    expect(message).toContain("The server's AI provider");
    expect(message).not.toContain('Check it in Settings');
  });

  test('SERVER_AI=off turns the fallback off and locks the setting', async () => {
    await offerServerLlm();
    serverAiConfig.allowed = false;

    expect((await chat(member)).status).toBe(400);
    expect((await ctx.authed('PUT', `${SETTINGS}/ai`, { monthlyCap: 5 })).status).toBe(409);
  });

  test('the availability route tells an account what the server offers and what it used', async () => {
    await offerServerLlm({ monthlyCap: 50 });
    await chat(member);
    await serverAiCountsSettled();

    const res = await member('GET', '/api/v1/assistant/server-ai');
    expect(res.status).toBe(200);
    expect((await json<DataEnvelope<unknown>>(res)).data).toEqual({
      llm: true,
      vision: false,
      monthlyCap: 50,
      used: 1,
    });
  });
});

describe('server AI settings', () => {
  test('an admin can only offer one of their own providers', async () => {
    const othersId = await addLlmProvider(member, OWN_KEY);
    const res = await ctx.authed('PUT', `${SETTINGS}/ai`, { llmProviderId: othersId });
    expect(res.status).toBe(400);
  });

  test('a member cannot change the server AI settings', async () => {
    const own = await addLlmProvider(member, OWN_KEY);
    expect((await member('PUT', `${SETTINGS}/ai`, { llmProviderId: own })).status).toBe(403);
  });

  test('the settings view and the audit row name no key', async () => {
    await offerServerLlm({ monthlyCap: 120 });

    const view = await ctx.authed('GET', SETTINGS);
    const text = await view.text();
    expect(text).not.toContain(SERVER_KEY);
    const ai = (JSON.parse(text) as DataEnvelope<{ ai: Record<string, unknown> }>).data.ai;
    expect(ai).toMatchObject({ monthlyCap: 120, defaultMonthlyCap: 200, allowed: true });
    const audit = await ctx.sql.get<{ details: unknown }>(
      "SELECT details FROM audit_events WHERE action = 'server.ai_changed'"
    );
    const details = typeof audit?.details === 'string' ? JSON.parse(audit.details) : audit?.details;
    expect(details).toEqual({ llm: true, monthlyCap: 120 });
  });

  test('removing the provider stops the fallback', async () => {
    const id = await addLlmProvider(ctx.authed, SERVER_KEY);
    await ctx.authed('PUT', `${SETTINGS}/ai`, { llmProviderId: id });
    expect((await ctx.authed('DELETE', `/api/v1/providers/${id}`)).status).toBe(204);

    expect((await chat(member)).status).toBe(400);
    const status = await member('GET', '/api/v1/assistant/server-ai');
    expect((await json<DataEnvelope<{ llm: boolean }>>(status)).data.llm).toBe(false);
  });

  test('a receipt upload that is turned away does not use a server request', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'vlm',
      providerType: 'openai-compatible',
      displayName: 'Receipts',
      credentials: { apiKey: SERVER_KEY },
      config: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
    });
    const visionProviderId = (await json<DataEnvelope<{ id: string }>>(res)).data.id;
    await ctx.authed('PUT', `${SETTINGS}/ai`, { visionProviderId });

    const form = new FormData();
    form.append('image', new File(['not an image'], 'r.txt', { type: 'text/plain' }));
    const { cookie } = await requestAs(ctx, memberId);
    const scan = await ctx.app.request('/api/v1/receipts/parse', {
      method: 'POST',
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
      body: form,
    });
    expect(scan.status).toBe(400);
    expect(await usage(memberId)).toBe(0);
  });
});

describe('server AI round trips', () => {
  test('the fallback resolves in one statement and adds only the usage write', async () => {
    await offerServerLlm({ monthlyCap: 1000 });
    const ownPath = await traceRequest(() => chat(ctx.authed));
    const fallback = await traceRequest(() => chat(member));
    const resolving = (sql: string[]) =>
      sql.filter((text) => /join "user_providers"/.test(text) && /server_ai_usage/.test(text));
    const counting = (sql: string[]) =>
      [...sql].filter((text) => /^insert into "server_ai_usage"/i.test(text));

    expect([ownPath.status, fallback.status]).toEqual([200, 200]);
    expect([resolving(ownPath.sql).length, resolving(fallback.sql).length]).toEqual([1, 1]);
    expect(counting([...ownPath.sql, ...ownPath.detachedSql])).toHaveLength(0);
    expect(counting([...fallback.sql, ...fallback.detachedSql])).toHaveLength(1);
    expect(fallback.roundTrips).toBe(
      ownPath.roundTrips + 1 - counting(fallback.detachedSql).length
    );
  });
});
