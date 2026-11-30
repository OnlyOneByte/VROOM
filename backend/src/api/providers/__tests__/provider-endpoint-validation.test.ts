import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import type { UserProvider } from '../../../db/schema';
import { SyncError, SyncErrorCode, ValidationError } from '../../../errors';
import { assignServerRole, builtInRoleId } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import {
  blockPrivateProviderEndpoints,
  defaultPrivateProviderEndpoints,
  usePrivateProviderEndpoints,
} from '../../../test-helpers/outbound';
import { encrypt } from '../../../utils/encryption';
import {
  EndpointNotAllowedError,
  outboundResolver,
  privateEndpointPolicy,
  privateEndpointPolicyFor,
  urlForAddress,
} from '../../../utils/outbound-url';
import { resolveModelSettings } from '../domains/model/model-registry';
import { postModelJson } from '../domains/model/model-transport';
import { s3RequestHandlerFor } from '../domains/storage/s3-compat-provider';
import { transferTimeoutMs as s3RequestTimeoutMs } from '../domains/storage/storage-provider';
import { healthCodeOf } from '../provider-status';
import { classifyPhotosApiError } from '../services/google-photos-service';

let ctx: TestApp;
const stubLookup = outboundResolver.lookup;
const stubConnectUrl = outboundResolver.connectUrl;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => {
  outboundResolver.lookup = stubLookup;
  outboundResolver.connectUrl = stubConnectUrl;
  globalThis.fetch = realFetch;
  ctx.close();
});

function s3Body(endpoint: string) {
  return {
    domain: 'storage',
    providerType: 's3',
    displayName: 'Bucket',
    credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    config: { endpoint, bucket: 'photos', region: 'us-east-1' },
  };
}

function modelBody(baseUrl: string) {
  return {
    domain: 'llm',
    providerType: 'openai-compatible',
    displayName: 'Model',
    credentials: { apiKey: 'sk-test' },
    config: { model: 'gpt-4o-mini', baseUrl },
  };
}

async function sendS3(request: Record<string, unknown>) {
  const handler = s3RequestHandlerFor(await privateEndpointPolicy()) as unknown as {
    handle: (request: unknown) => Promise<{
      response: {
        statusCode: number;
        headers: Record<string, string>;
        body: NodeJS.ReadableStream;
      };
    }>;
  };
  return handler.handle({
    protocol: 'https:',
    hostname: 'files.example.com',
    path: '/photos/k',
    method: 'GET',
    headers: {},
    ...request,
  });
}

async function insertStoredS3Provider(endpoint: string): Promise<string> {
  const id = `stored-s3-${Math.random().toString(36).slice(2)}`;
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
     VALUES (?, ?, 'storage', 's3', 'Stored', ?, ?, 'active')`,
    [
      id,
      ctx.user.id,
      encrypt(JSON.stringify({ accessKeyId: 'a', secretAccessKey: 'b' }), {
        rowId: id,
        userId: ctx.user.id,
        domain: 'storage',
      }),
      JSON.stringify({ endpoint, bucket: 'photos', region: 'us-east-1' }),
    ]
  );
  return id;
}

describe('provider endpoints when the admin allows private endpoints', () => {
  test.each([
    'http://169.254.169.254',
    'http://[fe80::1]',
    'http://[fd00:ec2::254]',
    'http://metadata.google.internal',
  ])('storage endpoint %s is rejected', async (endpoint) => {
    const res = await ctx.authed('POST', '/api/v1/providers', s3Body(endpoint));
    expect(res.status).toBe(400);
    expect(await ctx.sql.get('SELECT COUNT(*) AS n FROM user_providers')).toEqual({ n: 0 });
  });

  test('a model base URL on a link-local address is rejected', async () => {
    const res = await ctx.authed(
      'POST',
      '/api/v1/providers',
      modelBody('http://169.254.169.254/v1')
    );
    expect(res.status).toBe(400);
  });

  test.each([
    'http://localhost:9000',
    'http://192.168.1.20:9000',
    'https://10.0.0.5',
    'https://s3.example.com',
  ])('storage endpoint %s is accepted', async (endpoint) => {
    const res = await ctx.authed('POST', '/api/v1/providers', s3Body(endpoint));
    expect(res.status).toBe(201);
  });

  test('a self-hosted model base URL is accepted', async () => {
    const res = await ctx.authed(
      'POST',
      '/api/v1/providers',
      modelBody('http://localhost:11434/v1')
    );
    expect(res.status).toBe(201);
  });

  test('an update cannot move an endpoint to a link-local host', async () => {
    const created = await ctx.authed('POST', '/api/v1/providers', s3Body('https://s3.example.com'));
    const { id } = (await json<DataEnvelope<{ id: string }>>(created)).data;
    const res = await ctx.authed('PUT', `/api/v1/providers/${id}`, {
      config: { endpoint: 'http://169.254.169.254', bucket: 'photos', region: 'us-east-1' },
    });
    expect(res.status).toBe(400);
  });
});

describe('provider endpoints with private endpoints blocked', () => {
  blockPrivateProviderEndpoints();

  test.each([
    'https://127.0.0.1:9000',
    'https://10.0.0.5',
    'http://s3.example.com',
    'https://localhost:9000',
  ])('storage endpoint %s is rejected', async (endpoint) => {
    const res = await ctx.authed('POST', '/api/v1/providers', s3Body(endpoint));
    expect(res.status).toBe(400);
  });

  test.each(['https://192.168.0.10/v1', 'https://[::1]/v1', 'http://localhost:11434/v1'])(
    'model base URL %s is rejected',
    async (baseUrl) => {
      const res = await ctx.authed('POST', '/api/v1/providers', modelBody(baseUrl));
      expect(res.status).toBe(400);
    }
  );

  test('a public https endpoint is accepted', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', s3Body('https://s3.example.com'));
    expect(res.status).toBe(201);
  });

  test('an S3 provider whose host resolves to a private address never sends', async () => {
    outboundResolver.lookup = async () => ['10.0.0.9'];
    await expect(sendS3({})).rejects.toThrow(ValidationError);
  });

  test('a stored row saved while LAN hosts were allowed is refused when tested', async () => {
    const id = await insertStoredS3Provider('http://192.168.1.20:9000');
    const res = await ctx.authed('POST', `/api/v1/providers/${id}/test`);
    expect(res.status).toBe(400);
  });

  test('the refusal is recorded as an endpoint problem, so Settings can say why', async () => {
    const id = await insertStoredS3Provider('http://192.168.1.20:9000');
    await ctx.authed('POST', `/api/v1/providers/${id}/test`);
    const listed = (await (await ctx.authed('GET', '/api/v1/providers?domain=storage')).json()) as {
      data: { id: string; lastErrorCode: string | null }[];
    };
    expect(listed.data.find((p) => p.id === id)?.lastErrorCode).toBe('endpoint');
    expect(healthCodeOf(new EndpointNotAllowedError('x'))).toBe('endpoint');
    expect(healthCodeOf(new ValidationError('x'))).toBe('config');
    expect(healthCodeOf(new SyncError(SyncErrorCode.QUOTA_EXCEEDED, 'x'))).toBe('busy');
    expect(healthCodeOf(new SyncError(SyncErrorCode.NETWORK_ERROR, 'x'))).toBe('unreachable');
    expect(healthCodeOf({ $metadata: { httpStatusCode: 503 } })).toBe('busy');
    expect(healthCodeOf({ response: { status: 429 } })).toBe('busy');
    expect(healthCodeOf({ $metadata: { httpStatusCode: 502 } })).toBe('unreachable');
    expect(healthCodeOf(new Error('provider returned HTTP 504'))).toBe('unreachable');
  });

  test.each([
    [429, 'busy'],
    [500, 'busy'],
    [503, 'busy'],
    [502, 'unreachable'],
    [504, 'unreachable'],
  ] as const)(
    'a %i means the same thing from Google Photos, Drive, S3 and AI providers',
    (status, code) => {
      expect(healthCodeOf(classifyPhotosApiError(status, 'x'))).toBe(code);
      expect(healthCodeOf({ response: { status } })).toBe(code);
      expect(healthCodeOf({ $metadata: { httpStatusCode: status } })).toBe(code);
      expect(healthCodeOf(new Error(`vlm provider returned HTTP ${status}`))).toBe(code);
    }
  );

  test.each([
    ['plain http to a host name', 'http://nas.home.example:9000', ['93.184.215.14']],
    [
      'https to a host name that resolves to a private address',
      'https://minio.home.example',
      ['10.0.0.9'],
    ],
  ])(
    '%s is refused when tested and recorded as an endpoint problem',
    async (_case, endpoint, addresses) => {
      outboundResolver.lookup = async () => addresses;
      const id = await insertStoredS3Provider(endpoint);
      const res = await ctx.authed('POST', `/api/v1/providers/${id}/test`);
      expect(res.status).toBe(400);
      const listed = (await (
        await ctx.authed('GET', '/api/v1/providers?domain=storage')
      ).json()) as {
        data: { id: string; lastErrorCode: string | null }[];
      };
      expect(listed.data.find((p) => p.id === id)?.lastErrorCode).toBe('endpoint');
    }
  );
});

describe('provider endpoints with an admin allowlist', () => {
  usePrivateProviderEndpoints({ block: false, allow: '192.168.1.20:9000' });

  test('the allowlisted host and port is accepted', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'));
    expect(res.status).toBe(201);
  });

  test.each(['http://192.168.1.20:80', 'http://192.168.1.21:9000', 'http://localhost:9000'])(
    'storage endpoint %s outside the allowlist is rejected',
    async (endpoint) => {
      const res = await ctx.authed('POST', '/api/v1/providers', s3Body(endpoint));
      expect(res.status).toBe(400);
    }
  );

  test('a name that resolves to a public address over plain http is never sent to', async () => {
    outboundResolver.lookup = async () => ['93.184.215.14'];
    const sent: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      sent.push(String(input));
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    await expect(sendS3({ protocol: 'http:', hostname: 's3.example.com' })).rejects.toThrow(
      'S3 endpoint must use https'
    );
    expect(sent).toEqual([]);
  });
});

describe('stored provider rows are checked when used', () => {
  test('a stored row with a link-local endpoint is refused by the health check', async () => {
    const id = await insertStoredS3Provider('http://169.254.169.254');
    const res = await ctx.authed('POST', `/api/v1/providers/${id}/test`);
    expect(res.status).toBe(400);
  });

  test('an S3 provider whose host resolves to a link-local address never sends', async () => {
    outboundResolver.lookup = async () => ['169.254.169.254'];
    await expect(sendS3({})).rejects.toThrow(ValidationError);
  });
});

describe('model transport', () => {
  test('does not call a host that resolves to a disallowed address', async () => {
    outboundResolver.lookup = async () => ['169.254.169.254'];
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('{}');
    }) as unknown as typeof fetch;
    await expect(
      postModelJson({
        outbound: await privateEndpointPolicy(),
        domain: 'LLM',
        providerType: 'openai-compatible',
        model: 'm',
        url: 'https://models.example.com/v1/chat/completions',
        body: {},
        timeoutMs: 1000,
      })
    ).rejects.toThrow(ValidationError);
    expect(calls).toBe(0);
  });

  test('does not follow redirects', async () => {
    let redirect: RequestInit['redirect'];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      redirect = init?.redirect;
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } });
    }) as unknown as typeof fetch;
    await expect(
      postModelJson({
        outbound: await privateEndpointPolicy(),
        domain: 'LLM',
        providerType: 'openai-compatible',
        model: 'm',
        url: 'https://models.example.com/v1/chat/completions',
        body: {},
        timeoutMs: 1000,
      })
    ).rejects.toThrow('HTTP 302');
    expect(redirect).toBe('manual');
  });
});

function storedModelRow(baseUrl: string): UserProvider {
  return {
    id: 'stored-llm',
    userId: 'u1',
    domain: 'llm',
    providerType: 'openai-compatible',
    providerAccountId: null,
    displayName: 'Stored',
    credentials: encrypt(JSON.stringify({ apiKey: 'sk-test' }), {
      rowId: 'stored-llm',
      userId: 'u1',
      domain: 'llm',
    }),
    config: { model: 'gpt-4o-mini', baseUrl },
    status: 'active',
    lastSyncAt: null,
    lastErrorCode: null,
    lastCheckedAt: null,
    failureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe('stored model rows and model updates', () => {
  test('a stored model row with a link-local base URL is refused when resolved', async () => {
    await expect(
      resolveModelSettings(storedModelRow('http://169.254.169.254/v1'), 'LLM')
    ).rejects.toThrow(ValidationError);
    expect(
      (await resolveModelSettings(storedModelRow('http://localhost:11434/v1'), 'LLM')).baseUrl
    ).toBe('http://localhost:11434/v1');
  });

  test('an update cannot move a model base URL to a link-local host', async () => {
    const created = await ctx.authed(
      'POST',
      '/api/v1/providers',
      modelBody('https://api.openai.com/v1')
    );
    expect(created.status).toBe(201);
    const { id } = (await json<DataEnvelope<{ id: string }>>(created)).data;
    const res = await ctx.authed('PUT', `/api/v1/providers/${id}`, {
      config: { model: 'gpt-4o-mini', baseUrl: 'http://169.254.169.254/v1' },
    });
    expect(res.status).toBe(400);
  });
});

interface SeenRequest {
  method: string;
  host: string | null;
  contentLength: string | null;
  path: string;
  body: string;
}

function startLoopbackServer(respond: (req: Request) => Response) {
  const seen: SeenRequest[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seen.push({
        method: req.method,
        host: req.headers.get('host'),
        contentLength: req.headers.get('content-length'),
        path: `${url.pathname}${url.search}`,
        body: await req.text(),
      });
      return respond(req);
    },
  });
  return { seen, port: server.port, stop: () => server.stop(true) };
}

describe('outbound requests connect to the validated address', () => {
  test('a model request reaches the validated address and keeps the original host', async () => {
    const server = startLoopbackServer(() => Response.json({ ok: true }));
    let lookups = 0;
    outboundResolver.lookup = async () => {
      lookups++;
      return lookups === 1 ? ['127.0.0.1'] : ['169.254.169.254'];
    };
    outboundResolver.connectUrl = urlForAddress;
    try {
      const body = await postModelJson<{ ok: boolean }>({
        outbound: await privateEndpointPolicy(),
        domain: 'LLM',
        providerType: 'openai-compatible',
        model: 'm',
        url: `http://models.pinned.test:${server.port}/v1/chat/completions`,
        body: { hello: 'world' },
        timeoutMs: 5000,
      });
      expect(body).toEqual({ ok: true });
      expect(lookups).toBe(1);
      expect(server.seen).toHaveLength(1);
      expect(server.seen[0]?.host).toBe(`models.pinned.test:${server.port}`);
      expect(server.seen[0]?.path).toBe('/v1/chat/completions');
    } finally {
      server.stop();
    }
  });

  test('S3 requests reach the validated address and keep the original host', async () => {
    const server = startLoopbackServer((req) =>
      req.method === 'GET'
        ? new Response('photo-bytes', { headers: { etag: '"abc"' } })
        : new Response(null, { status: 200 })
    );
    let lookups = 0;
    outboundResolver.lookup = async () => {
      lookups++;
      return ['127.0.0.1'];
    };
    outboundResolver.connectUrl = urlForAddress;
    const target = { protocol: 'http:', hostname: 'minio.pinned.test', port: server.port };
    try {
      const put = await sendS3({
        ...target,
        method: 'PUT',
        path: '/photos/a%20b.jpg',
        headers: { 'content-type': 'image/jpeg' },
        body: Buffer.from('uploaded'),
      });
      expect(put.response.statusCode).toBe(200);

      const get = await sendS3({
        ...target,
        path: '/photos',
        query: { 'list-type': '2', prefix: "VROOM/it's (1)*", uploads: null },
      });
      expect(get.response.statusCode).toBe(200);
      expect(get.response.headers.etag).toBe('"abc"');
      expect(get.response.body).toBeInstanceOf(Readable);
      const chunks: Buffer[] = [];
      for await (const chunk of get.response.body) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString()).toBe('photo-bytes');

      expect(server.seen.map((r) => r.method)).toEqual(['PUT', 'GET']);
      expect(server.seen.every((r) => r.host === `minio.pinned.test:${server.port}`)).toBe(true);
      expect(server.seen[0]?.body).toBe('uploaded');
      expect(server.seen[1]?.path).toBe(
        '/photos?list-type=2&prefix=VROOM%2Fit%27s%20%281%29%2A&uploads'
      );
      expect(lookups).toBe(2);
    } finally {
      server.stop();
    }
  });

  test('a streamed S3 request body is sent with its content length', async () => {
    const server = startLoopbackServer(() => new Response(null, { status: 200 }));
    outboundResolver.lookup = async () => ['127.0.0.1'];
    outboundResolver.connectUrl = urlForAddress;
    try {
      const put = await sendS3({
        protocol: 'http:',
        hostname: 'minio.pinned.test',
        port: server.port,
        method: 'PUT',
        path: '/photos/streamed.jpg',
        body: Readable.from([Buffer.from('up'), Buffer.from('loaded')]),
      });
      expect(put.response.statusCode).toBe(200);
      expect(server.seen[0]?.body).toBe('uploaded');
      expect(server.seen[0]?.contentLength).toBe('8');
    } finally {
      server.stop();
    }
  });
});

describe('provider endpoints by default: local providers until a second account exists', () => {
  defaultPrivateProviderEndpoints();

  async function addAccount(id: string): Promise<void> {
    await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
      id,
      `${id}@example.com`,
      'Another person',
    ]);
  }

  test('with one account, a LAN storage endpoint and a local model are accepted', async () => {
    expect(
      (await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'))).status
    ).toBe(201);
    expect(
      (await ctx.authed('POST', '/api/v1/providers', modelBody('http://localhost:11434/v1'))).status
    ).toBe(201);
  });

  test('with one account, metadata addresses are still refused', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', s3Body('http://169.254.169.254'));
    expect(res.status).toBe(400);
  });

  test('the demo account does not count as a second account', async () => {
    await addAccount('demo-garage');
    const res = await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'));
    expect(res.status).toBe(201);
  });

  test('once a second account exists, private targets are refused, including stored ones', async () => {
    const created = await ctx.authed(
      'POST',
      '/api/v1/providers',
      s3Body('http://192.168.1.20:9000')
    );
    expect(created.status).toBe(201);
    const { id } = (await json<DataEnvelope<{ id: string }>>(created)).data;

    await addAccount('second-person');

    const again = await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.21:9000'));
    expect(again.status).toBe(400);
    expect((await ctx.authed('POST', `/api/v1/providers/${id}/test`)).status).toBe(400);
    expect(
      (await ctx.authed('POST', '/api/v1/providers', s3Body('https://s3.example.com'))).status
    ).toBe(201);
  });
});

describe('an explicit PRIVATE_PROVIDER_ENDPOINTS wins over the account count', () => {
  usePrivateProviderEndpoints({ block: false, allow: '192.168.1.20:9000' });

  test('with one account, only the listed target is allowed', async () => {
    expect(
      (await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.21:9000'))).status
    ).toBe(400);
    expect(
      (await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'))).status
    ).toBe(201);
  });

  test('with two accounts, the listed target is still allowed', async () => {
    await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
      'listed-second',
      'listed-second@example.com',
      'Another person',
    ]);
    expect(
      (await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'))).status
    ).toBe(201);
  });
});

describe('with ADMIN_EMAILS set, only admins reach private targets', () => {
  defaultPrivateProviderEndpoints();
  const admin = CONFIG as { adminEmails: string[] };
  let previousAdmins: string[];
  let member: Awaited<ReturnType<typeof requestAs>>;
  let memberId: string;

  beforeEach(async () => {
    previousAdmins = admin.adminEmails;
    admin.adminEmails = [ctx.user.email.toLowerCase()];
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    memberId = `member-${crypto.randomUUID()}`;
    await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
      memberId,
      `${memberId}@example.com`,
      'Member',
    ]);
    await assignServerRole(appContext().asyncDb, memberId, 'member');
    member = await requestAs(ctx, memberId);
  });
  afterEach(() => {
    admin.adminEmails = previousAdmins;
  });

  test('the admin can save a LAN endpoint even though a second account exists', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'));
    expect(res.status).toBe(201);
  });

  test('a listed email alone does not reach private targets without the admin role', async () => {
    admin.adminEmails = [ctx.user.email.toLowerCase(), `${memberId}@example.com`];
    expect(
      (await member.request('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'))).status
    ).toBe(400);
  });

  test('a disabled admin does not reach private targets', async () => {
    await ctx.sql.run(
      'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, NULL, ?)',
      [`ra-${memberId}`, memberId, builtInRoleId('admin'), ctx.user.id]
    );
    await ctx.sql.run('UPDATE users SET disabled_at = ? WHERE id = ?', [Date.now(), memberId]);
    const policy = await privateEndpointPolicyFor(memberId);
    const handler = s3RequestHandlerFor(policy) as unknown as {
      handle: (request: unknown) => Promise<unknown>;
    };
    await expect(
      handler.handle({
        protocol: 'http:',
        hostname: '192.168.1.20',
        port: 9000,
        path: '/',
        method: 'GET',
        headers: {},
      })
    ).rejects.toThrow(ValidationError);
  });

  test('a disabled admin gets the admin-only policy, checked without a request', async () => {
    await ctx.sql.run(
      'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, NULL, ?)',
      [`ra-${memberId}`, memberId, builtInRoleId('admin'), ctx.user.id]
    );
    expect((await privateEndpointPolicyFor(memberId)).allowAll).toBe(true);
    await ctx.sql.run('UPDATE users SET disabled_at = ? WHERE id = ?', [Date.now(), memberId]);
    expect(await privateEndpointPolicyFor(memberId)).toMatchObject({
      allowAll: false,
      adminOnly: true,
    });
  });

  test("a member's LAN endpoint is refused with a reason that names the admin rule", async () => {
    const res = await member.request(
      'POST',
      '/api/v1/providers',
      s3Body('http://192.168.1.20:9000')
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("only this server's admin may use");
  });

  test('a user who holds the built-in admin role, but is not listed in ADMIN_EMAILS, is an admin too', async () => {
    await ctx.sql.run(
      'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, NULL, ?)',
      [`ra-${memberId}`, memberId, builtInRoleId('admin'), ctx.user.id]
    );
    const res = await member.request(
      'POST',
      '/api/v1/providers',
      s3Body('http://192.168.1.20:9000')
    );
    expect(res.status).toBe(201);
  });

  test('a member cannot save a LAN endpoint or a local model, but can save public https', async () => {
    expect(
      (await member.request('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'))).status
    ).toBe(400);
    expect(
      (await member.request('POST', '/api/v1/providers', modelBody('http://localhost:11434/v1')))
        .status
    ).toBe(400);
    expect(
      (await member.request('POST', '/api/v1/providers', s3Body('https://s3.example.com'))).status
    ).toBe(201);
  });

  test("a member's update cannot move an endpoint onto the LAN", async () => {
    const created = await member.request(
      'POST',
      '/api/v1/providers',
      s3Body('https://s3.example.com')
    );
    const { id } = (await json<DataEnvelope<{ id: string }>>(created)).data;
    const res = await member.request('PUT', `/api/v1/providers/${id}`, {
      config: { endpoint: 'http://192.168.1.20:9000', bucket: 'photos', region: 'us-east-1' },
    });
    expect(res.status).toBe(400);
  });

  test("a member's stored LAN provider is refused when tested", async () => {
    const id = `member-s3-${crypto.randomUUID()}`;
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
       VALUES (?, ?, 'storage', 's3', 'Stored', ?, ?, 'active')`,
      [
        id,
        memberId,
        encrypt(JSON.stringify({ accessKeyId: 'a', secretAccessKey: 'b' }), {
          rowId: id,
          userId: memberId,
          domain: 'storage',
        }),
        JSON.stringify({
          endpoint: 'http://192.168.1.20:9000',
          bucket: 'photos',
          region: 'us-east-1',
        }),
      ]
    );
    expect((await member.request('POST', `/api/v1/providers/${id}/test`)).status).toBe(400);
  });

  test("a member's public-looking host that resolves to the LAN is refused at request time", async () => {
    outboundResolver.lookup = async () => ['10.0.0.9'];
    const sent: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      sent.push(String(input));
      return new Response('{}');
    }) as typeof fetch;
    const handler = s3RequestHandlerFor(await privateEndpointPolicyFor(memberId)) as unknown as {
      handle: (request: unknown) => Promise<unknown>;
    };
    await expect(
      handler.handle({
        protocol: 'https:',
        hostname: 'files.example.com',
        path: '/',
        method: 'GET',
        headers: {},
      })
    ).rejects.toThrow(ValidationError);

    const settings = await resolveModelSettings(
      {
        id: 'm',
        userId: memberId,
        domain: 'llm',
        providerType: 'openai-compatible',
        credentials: encrypt(JSON.stringify({ apiKey: 'sk' }), {
          rowId: 'm',
          userId: memberId,
          domain: 'llm',
        }),
        config: { model: 'm', baseUrl: 'https://llm.example.com/v1' },
      } as unknown as UserProvider,
      'LLM'
    );
    await expect(
      postModelJson({
        domain: 'LLM',
        providerType: 'openai-compatible',
        model: 'm',
        url: 'https://llm.example.com/v1/chat/completions',
        body: {},
        timeoutMs: 1000,
        outbound: settings.outbound,
      })
    ).rejects.toThrow(ValidationError);
    expect(sent).toEqual([]);
  });

  test('the admin is held to an explicit PRIVATE_PROVIDER_ENDPOINTS list', async () => {
    const endpoints = CONFIG as { privateProviderEndpoints: { block: boolean; allow: string } };
    const before = endpoints.privateProviderEndpoints;
    endpoints.privateProviderEndpoints = { block: false, allow: '192.168.1.20:9000' };
    try {
      expect(
        (await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.21:9000'))).status
      ).toBe(400);
      expect(
        (await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'))).status
      ).toBe(201);
      expect(
        (await member.request('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000')))
          .status
      ).toBe(400);
    } finally {
      endpoints.privateProviderEndpoints = before;
    }
  });

  test('BLOCK_PRIVATE_PROVIDER_ENDPOINTS refuses the admin too, and metadata is never allowed', async () => {
    expect(
      (await ctx.authed('POST', '/api/v1/providers', s3Body('http://169.254.169.254'))).status
    ).toBe(400);
    const endpoints = CONFIG as { privateProviderEndpoints: { block: boolean; allow: string } };
    const before = endpoints.privateProviderEndpoints;
    endpoints.privateProviderEndpoints = { block: true, allow: 'allow' };
    try {
      expect(
        (await ctx.authed('POST', '/api/v1/providers', s3Body('http://192.168.1.20:9000'))).status
      ).toBe(400);
    } finally {
      endpoints.privateProviderEndpoints = before;
    }
  });
});

describe('S3 request deadlines', () => {
  test('every request gets a deadline, longer for a large upload', () => {
    expect(s3RequestTimeoutMs(0)).toBe(5 * 60_000);
    expect(s3RequestTimeoutMs(10 * 1024 * 1024)).toBe(5 * 60_000);
    const backup = s3RequestTimeoutMs(50 * 1024 * 1024);
    expect(backup).toBeGreaterThan(5 * 60_000);
    expect(backup).toBeLessThan(10 * 60_000);
  });

  test('the request is sent with an abort signal that follows the caller', async () => {
    outboundResolver.lookup = async () => ['93.184.215.14'];
    let signal: AbortSignal | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const caller = new AbortController();
    const handler = s3RequestHandlerFor(await privateEndpointPolicy()) as unknown as {
      handle: (request: unknown, options: { abortSignal: AbortSignal }) => Promise<unknown>;
    };

    await handler.handle(
      { protocol: 'https:', hostname: 'files.example.com', path: '/k', method: 'GET', headers: {} },
      { abortSignal: caller.signal }
    );

    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    caller.abort();
    expect(signal?.aborted).toBe(true);
  });

  test('a request with no caller signal still gets one for its deadline', async () => {
    outboundResolver.lookup = async () => ['93.184.215.14'];
    let signal: AbortSignal | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const handler = s3RequestHandlerFor(await privateEndpointPolicy()) as unknown as {
      handle: (request: unknown, options?: { abortSignal?: AbortSignal }) => Promise<unknown>;
    };

    await handler.handle({
      protocol: 'https:',
      hostname: 'files.example.com',
      path: '/k',
      method: 'GET',
      headers: {},
    });

    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
  });
});
