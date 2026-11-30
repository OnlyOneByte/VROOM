import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { isSyncError, SyncErrorCode } from '../../../../../errors';
import { startFakeWebDav } from '../../../../../test-helpers/fake-webdav-server';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../../../test-helpers/http-client';
import {
  ADMIN_ONLY_PRIVATE,
  AdminOnlyTargetError,
  ALLOW_PRIVATE,
} from '../../../../../utils/outbound-url';
import { ProviderConfigError } from '../storage-provider';
import { parseMultistatus, WebDavProvider } from '../webdav-provider';

const dav = startFakeWebDav();
afterAll(() => dav.stop());

function provider(password = dav.password, url = dav.url): WebDavProvider {
  return new WebDavProvider({ url, username: dav.username }, password, ALLOW_PRIVATE);
}

async function failureOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to fail');
}

describe('WebDavProvider against a local WebDAV server', () => {
  test('every request carries Basic auth for the configured user', async () => {
    dav.requests.length = 0;
    await provider().healthCheck();
    const expected = `Basic ${Buffer.from(`${dav.username}:${dav.password}`).toString('base64')}`;
    expect(dav.requests.length).toBeGreaterThan(0);
    expect(dav.requests.every((r) => r.authorization === expected)).toBe(true);
  });

  test('an upload creates its folders first, then stores the file under them', async () => {
    const ref = await provider().upload({
      fileName: 'receipt.jpg',
      buffer: Buffer.from('bytes'),
      mimeType: 'image/jpeg',
      entityType: 'expense',
      entityId: 'e-1',
      pathHint: 'receipts/2026',
    });
    expect(ref.externalId).toMatch(/^receipts\/2026\/expense\/e-1\/[0-9a-f-]{36}-receipt\.jpg$/);
    expect(dav.folders.has('/dav/files/me/vroom/receipts/2026/expense/e-1/')).toBe(true);
    expect((await provider().download(ref)).toString()).toBe('bytes');
  });

  test('a wrong password is an auth failure that never repeats the password', async () => {
    const error = await failureOf(() => provider('wrong-password-xyz').healthCheck());
    expect(isSyncError(error) && error.code).toBe(SyncErrorCode.AUTH_INVALID);
    expect(String((error as Error).message)).not.toContain('wrong-password-xyz');
    const upload = await failureOf(() =>
      provider('wrong-password-xyz').upload({
        fileName: 'a.zip',
        buffer: Buffer.from('x'),
        mimeType: 'application/zip',
        entityType: 'backup',
        entityId: 'b',
        pathHint: '',
        rawPath: 'backups',
      })
    );
    expect(JSON.stringify(upload, Object.getOwnPropertyNames(upload))).not.toContain(
      'wrong-password-xyz'
    );
  });

  test('a folder URL that does not exist is a config problem, not a silent false', async () => {
    const missing = `${dav.url}no-such-folder/`;
    const error = await failureOf(() => provider(dav.password, missing).healthCheck());
    expect(error).toBeInstanceOf(ProviderConfigError);
  });

  test('list returns only the files directly in the folder, and a missing folder is empty', async () => {
    const p = provider();
    await p.upload({
      fileName: 'one.zip',
      buffer: Buffer.from('1'),
      mimeType: 'application/zip',
      entityType: 'b',
      entityId: 'b',
      pathHint: '',
      rawPath: 'lists/a',
    });
    await p.upload({
      fileName: 'deep.zip',
      buffer: Buffer.from('2'),
      mimeType: 'application/zip',
      entityType: 'b',
      entityId: 'b',
      pathHint: '',
      rawPath: 'lists/a/deeper',
    });
    const files = await p.list('lists/a');
    expect(files.map((f) => [f.key, f.name, f.size])).toEqual([['lists/a/one.zip', 'one.zip', 1]]);
    expect(await p.list('lists/none')).toEqual([]);
  });

  test('download refuses a file over the size limit', async () => {
    const p = provider();
    const ref = await p.upload({
      fileName: 'big.bin',
      buffer: Buffer.alloc(2 * 1024 * 1024),
      mimeType: 'application/octet-stream',
      entityType: 'b',
      entityId: 'b',
      pathHint: '',
      rawPath: 'big',
    });
    await expect(p.download(ref, { maxBytes: 1024 * 1024 })).rejects.toThrow('larger than');
  });
});

describe('WebDavProvider stays inside its folder', () => {
  test('an upload file name cannot leave the folder', async () => {
    dav.requests.length = 0;
    const ref = await provider().upload({
      fileName: '/../../../../Documents/x.jpg',
      buffer: Buffer.from('x'),
      mimeType: 'image/jpeg',
      entityType: 'expense',
      entityId: 'e-2',
      pathHint: 'receipts',
    });
    expect(ref.externalId).not.toContain('..');
    expect(dav.requests.every((r) => r.path.startsWith('/dav/files/me/vroom/'))).toBe(true);
    const raw = await provider().upload({
      fileName: '..',
      buffer: Buffer.from('y'),
      mimeType: 'application/zip',
      entityType: 'backup',
      entityId: 'b',
      pathHint: '',
      rawPath: 'backups',
    });
    expect(raw.externalId).toBe('backups/_');
  });

  test('a stored key with a parent segment is refused before any request', async () => {
    dav.requests.length = 0;
    const ref = { providerType: 'webdav', externalId: 'receipts/../../../other/secret.txt' };
    await expect(provider().download(ref)).rejects.toThrow('Path traversal');
    await expect(provider().delete(ref)).rejects.toThrow('Path traversal');
    expect(dav.requests).toEqual([]);
  });

  test('list keeps only direct children even when the server ignores Depth: 1', async () => {
    const body = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${[
      ['/dav/f/', true],
      ['/dav/f/a.zip', false],
      ['/dav/f/sub/', true],
      ['/dav/f/sub/deep.zip', false],
      ['/elsewhere/x.zip', false],
    ]
      .map(
        ([href, folder]) =>
          `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${folder ? '<d:resourcetype><d:collection/></d:resourcetype>' : '<d:resourcetype/><d:getcontentlength>1</d:getcontentlength>'}</d:prop></d:propstat></d:response>`
      )
      .join('')}</d:multistatus>`;
    const stub = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(body, { status: 207 }),
    });
    try {
      const p = new WebDavProvider(
        { url: `http://127.0.0.1:${stub.port}/dav/`, username: 'u' },
        'p',
        ALLOW_PRIVATE
      );
      expect((await p.list('f')).map((file) => file.key)).toEqual(['f/a.zip']);
    } finally {
      stub.stop(true);
    }
  });
});

describe('parseMultistatus', () => {
  test('reads hrefs, sizes and dates whatever namespace prefix the server uses', () => {
    const xml = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:lp1="DAV:">
      <D:response><D:href>/dav/a%20b/</D:href><D:propstat><D:prop><lp1:resourcetype><D:collection/></lp1:resourcetype></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/a%20b/R&amp;D.zip</D:href><D:propstat><D:prop><lp1:resourcetype/><lp1:getcontentlength>42</lp1:getcontentlength><lp1:getlastmodified>Fri, 02 Jan 2026 03:04:05 GMT</lp1:getlastmodified></D:prop></D:propstat></D:response>
    </D:multistatus>`;
    expect(parseMultistatus(xml)).toEqual([
      { href: '/dav/a%20b/', collection: true, size: 0, lastModified: new Date(0).toISOString() },
      {
        href: '/dav/a%20b/R&D.zip',
        collection: false,
        size: 42,
        lastModified: '2026-01-02T03:04:05.000Z',
      },
    ]);
  });
});

describe('WebDAV provider routes', () => {
  let ctx: TestApp;
  beforeEach(async () => {
    ctx = await createTestApp();
  }, SETUP_TIMEOUT_MS);
  afterEach(() => ctx.close());

  const create = () =>
    ctx.authed('POST', '/api/v1/providers', {
      domain: 'storage',
      providerType: 'webdav',
      displayName: 'Nextcloud',
      credentials: { password: 'route-secret-pass' },
      config: { url: 'https://cloud.example.com/remote.php/dav/files/me/vroom', username: 'me' },
    });

  test('creates a WebDAV provider and never returns or stores the password in clear', async () => {
    const res = await create();
    expect(res.status).toBe(201);
    const body = await res.text();
    expect(body).not.toContain('route-secret-pass');
    const list = await (await ctx.authed('GET', '/api/v1/providers')).text();
    expect(list).not.toContain('route-secret-pass');
    const row = await ctx.sql.get<{ credentials: string }>(
      "SELECT credentials FROM user_providers WHERE provider_type = 'webdav'"
    );
    expect(row?.credentials).toBeTruthy();
    expect(row?.credentials).not.toContain('route-secret-pass');
  });

  test('refuses a create without a password, or without a URL and username', async () => {
    const noPassword = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'storage',
      providerType: 'webdav',
      displayName: 'Nextcloud',
      credentials: {},
      config: { url: 'https://cloud.example.com/dav', username: 'me' },
    });
    expect(noPassword.status).toBe(400);
    const noUrl = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'storage',
      providerType: 'webdav',
      displayName: 'Nextcloud',
      credentials: { password: 'p' },
      config: { username: 'me' },
    });
    expect(noUrl.status).toBe(400);
    const list = await ctx.authed('GET', '/api/v1/providers');
    expect((await json<DataEnvelope<unknown[]>>(list)).data).toHaveLength(0);
  });

  test('a URL with a password written into it is refused, and nothing is stored', async () => {
    const res = await ctx.authed('POST', '/api/v1/providers', {
      domain: 'storage',
      providerType: 'webdav',
      displayName: 'Nextcloud',
      credentials: { password: 'p' },
      config: { url: 'https://me:inline-secret@cloud.example.com/dav', username: 'me' },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('inline-secret');
    const list = await ctx.authed('GET', '/api/v1/providers');
    expect((await json<DataEnvelope<unknown[]>>(list)).data).toHaveLength(0);
  });

  test('changing the URL without re-entering the password is refused', async () => {
    const created = (await json<DataEnvelope<{ id: string }>>(await create())).data;
    const res = await ctx.authed('PUT', `/api/v1/providers/${created.id}`, {
      config: { url: 'https://evil.example.net/dav', username: 'me' },
    });
    expect(res.status).toBe(400);
  });
});

describe('a connection test refused by the admin rule', () => {
  test('keeps the admin-only reason instead of reporting the server as unreachable', async () => {
    const p = new WebDavProvider(
      { url: dav.url, username: dav.username },
      dav.password,
      ADMIN_ONLY_PRIVATE
    );
    await expect(p.healthCheck()).rejects.toBeInstanceOf(AdminOnlyTargetError);
  });
});
