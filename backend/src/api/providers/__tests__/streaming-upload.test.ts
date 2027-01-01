import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { drive_v3 } from '@googleapis/drive';
import { SyncErrorCode } from '../../../errors';
import { startFakeWebDav } from '../../../test-helpers/fake-webdav-server';
import { ALLOW_PRIVATE, outboundResolver, urlForAddress } from '../../../utils/outbound-url';
import { S3CompatProvider } from '../domains/storage/s3-compat-provider';
import {
  credentialFailureOf,
  type FileUploadParams,
  fileParts,
  isProviderBusy,
  UPLOAD_PART_BYTES,
} from '../domains/storage/storage-provider';
import { WebDavProvider } from '../domains/storage/webdav-provider';
import { GoogleDriveService } from '../services/google-drive-service';

let dir: string;
let large: { path: string; bytes: Buffer };
let small: { path: string; bytes: Buffer };

function pattern(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 13)) & 0xff;
  return bytes;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vroom-upload-test-'));
  large = { path: join(dir, 'large.zip'), bytes: pattern(2 * UPLOAD_PART_BYTES + 1234) };
  small = { path: join(dir, 'small.zip'), bytes: pattern(4321) };
  await writeFile(large.path, large.bytes);
  await writeFile(small.path, small.bytes);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

function params(file: { path: string; bytes: Buffer }): FileUploadParams {
  return {
    filePath: file.path,
    size: file.bytes.length,
    fileName: 'vroom-backup-1.zip',
    mimeType: 'application/zip',
    entityType: 'backup',
    entityId: 'u1',
    pathHint: '',
    rawPath: 'Backups',
  };
}

const { lookup, connectUrl } = outboundResolver;
afterEach(() => {
  outboundResolver.lookup = lookup;
  outboundResolver.connectUrl = connectUrl;
});

const xml = (text: string) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?>${text}`, {
    headers: { 'content-type': 'application/xml' },
  });

function s3CallOf(method: string, q: URLSearchParams): string {
  if (q.has('uploads')) return 'create';
  if (q.has('partNumber')) return `part ${q.get('partNumber')}`;
  if (q.has('uploadId')) return method === 'DELETE' ? 'abort' : 'complete';
  return `${method} object`;
}

function fakeS3(options: { refusePart?: number } = {}) {
  const objects = new Map<string, Buffer>();
  const parts = new Map<number, Buffer>();
  const seen: { call: string; bodyLength: number }[] = [];
  const reply: Record<string, (key: string, body: Buffer, n: number) => Response> = {
    create: (key) =>
      xml(
        `<InitiateMultipartUploadResult><Bucket>bucket</Bucket><Key>${key}</Key><UploadId>up-1</UploadId></InitiateMultipartUploadResult>`
      ),
    part: (_key, body, n) => {
      if (n === options.refusePart) {
        return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
      }
      parts.set(n, body);
      return new Response(null, { headers: { etag: `"etag-${n}"` } });
    },
    complete: (key, body) => {
      const order = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)];
      objects.set(key, Buffer.concat(order.map((m) => parts.get(Number(m[1])) ?? Buffer.alloc(0))));
      return xml(
        `<CompleteMultipartUploadResult><Bucket>bucket</Bucket><Key>${key}</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>`
      );
    },
    abort: () => new Response(null, { status: 204 }),
    'PUT object': (key, body) => {
      objects.set(key, body);
      return new Response(null, { headers: { etag: '"one"' } });
    },
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = Buffer.from(await req.arrayBuffer());
      const call = s3CallOf(req.method, url.searchParams);
      seen.push({ call, bodyLength: body.length });
      const handle = reply[call.startsWith('part ') ? 'part' : call];
      const key = decodeURIComponent(url.pathname.slice('/bucket/'.length));
      const n = Number(url.searchParams.get('partNumber'));
      return handle ? handle(key, body, n) : new Response(null, { status: 404 });
    },
  });
  outboundResolver.lookup = async () => ['127.0.0.1'];
  outboundResolver.connectUrl = urlForAddress;
  const provider = new S3CompatProvider(
    { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
    { endpoint: `http://s3.test:${server.port}`, bucket: 'bucket', region: 'us-east-1' },
    ALLOW_PRIVATE
  );
  return { server, provider, objects, seen };
}

describe('S3 uploads a backup file in parts', () => {
  test('a large file goes up part by part, no part over the part size, and arrives whole', async () => {
    const s3 = fakeS3();
    try {
      const ref = await s3.provider.uploadFile(params(large));

      expect(ref.externalId).toBe('Backups/vroom-backup-1.zip');
      expect(s3.seen.map((r) => r.call)).toEqual([
        'create',
        'part 1',
        'part 2',
        'part 3',
        'complete',
      ]);
      const partSizes = s3.seen.filter((r) => r.call.startsWith('part ')).map((r) => r.bodyLength);
      expect(Math.max(...partSizes)).toBeLessThanOrEqual(UPLOAD_PART_BYTES);
      expect(s3.objects.get('Backups/vroom-backup-1.zip')?.equals(large.bytes)).toBe(true);
    } finally {
      s3.server.stop(true);
    }
  });

  test('a refused part stops the upload and abandons it on the server', async () => {
    const s3 = fakeS3({ refusePart: 2 });
    try {
      await expect(s3.provider.uploadFile(params(large))).rejects.toBeDefined();

      expect(s3.seen.map((r) => r.call)).toEqual(['create', 'part 1', 'part 2', 'abort']);
      expect(s3.objects.size).toBe(0);
    } finally {
      s3.server.stop(true);
    }
  });

  test('a file within one part is a single upload', async () => {
    const s3 = fakeS3();
    try {
      await s3.provider.uploadFile(params(small));

      expect(s3.seen.map((r) => r.call)).toEqual(['PUT object']);
      expect(s3.objects.get('Backups/vroom-backup-1.zip')?.equals(small.bytes)).toBe(true);
    } finally {
      s3.server.stop(true);
    }
  });
});

function fakeDrive(
  options: { startStatus?: number; startBody?: unknown; wrongRange?: boolean } = {}
) {
  const received: Buffer[] = [];
  const requests: { method: string; range: string | null; auth: string | null; length: number }[] =
    [];
  let metadata: unknown;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = Buffer.from(await req.arrayBuffer());
      requests.push({
        method: req.method,
        range: req.headers.get('content-range'),
        auth: req.headers.get('authorization'),
        length: body.length,
      });
      if (req.method === 'POST') {
        if (options.startStatus) {
          return Response.json(options.startBody ?? {}, { status: options.startStatus });
        }
        expect(url.searchParams.get('uploadType')).toBe('resumable');
        metadata = JSON.parse(body.toString());
        return new Response(null, { headers: { location: `${url.origin}/session/1` } });
      }
      received.push(body);
      if (req.headers.get('content-range') === 'bytes */0') {
        return Response.json({ id: 'empty-1' });
      }
      const total = Number(req.headers.get('content-range')?.split('/')[1]);
      const have = received.reduce((n, b) => n + b.length, 0);
      if (have === total) return Response.json({ id: 'file-1', webViewLink: 'https://drive/f1' });
      const end = options.wrongRange ? have - 2 : have - 1;
      return new Response(null, { status: 308, headers: { range: `bytes=0-${end}` } });
    },
  });
  let tokens = 0;
  const service = new GoogleDriveService('refresh', {} as drive_v3.Drive, {
    url: `http://127.0.0.1:${server.port}/upload`,
    accessToken: async () => `token-${++tokens}`,
  });
  return { server, service, received, requests, metadata: () => metadata };
}

describe('Google Drive uploads a backup file in resumable chunks', () => {
  test('each chunk carries its byte range, none is over the part size, and the file arrives whole', async () => {
    const drive = fakeDrive();
    try {
      const file = await drive.service.uploadFileFromPath(
        'vroom-backup-1.zip',
        { path: large.path, size: large.bytes.length },
        'application/zip',
        'folder-1'
      );

      expect(file.id).toBe('file-1');
      expect(drive.metadata()).toEqual({ name: 'vroom-backup-1.zip', parents: ['folder-1'] });
      const chunks = drive.requests.filter((r) => r.method === 'PUT');
      expect(chunks.map((r) => r.range)).toEqual([
        `bytes 0-${UPLOAD_PART_BYTES - 1}/${large.bytes.length}`,
        `bytes ${UPLOAD_PART_BYTES}-${2 * UPLOAD_PART_BYTES - 1}/${large.bytes.length}`,
        `bytes ${2 * UPLOAD_PART_BYTES}-${large.bytes.length - 1}/${large.bytes.length}`,
      ]);
      expect(Math.max(...chunks.map((r) => r.length))).toBeLessThanOrEqual(UPLOAD_PART_BYTES);
      expect(drive.requests.map((r) => r.auth)).toEqual([
        'Bearer token-1',
        'Bearer token-2',
        'Bearer token-3',
        'Bearer token-4',
      ]);
      expect(Buffer.concat(drive.received).equals(large.bytes)).toBe(true);
    } finally {
      drive.server.stop(true);
    }
  });

  test('a refused session start is a credential failure', async () => {
    const drive = fakeDrive({ startStatus: 401 });
    try {
      const failure = await drive.service
        .uploadFileFromPath(
          'b.zip',
          { path: small.path, size: small.bytes.length },
          'application/zip'
        )
        .catch((error: unknown) => error);

      expect(credentialFailureOf(failure)?.code).toBe(SyncErrorCode.AUTH_INVALID);
    } finally {
      drive.server.stop(true);
    }
  });

  test('a chunk the server did not fully keep stops the upload', async () => {
    const drive = fakeDrive({ wrongRange: true });
    try {
      await expect(
        drive.service.uploadFileFromPath(
          'b.zip',
          { path: large.path, size: large.bytes.length },
          'application/zip'
        )
      ).rejects.toThrow('Google Drive upload failed with HTTP 308');
      expect(drive.requests.filter((r) => r.method === 'PUT')).toHaveLength(1);
    } finally {
      drive.server.stop(true);
    }
  });
});

describe('Google Drive upload edge cases', () => {
  test('a refusal for rate limiting is a busy provider, not a credential failure', async () => {
    const drive = fakeDrive({
      startStatus: 403,
      startBody: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } },
    });
    try {
      const failure = await drive.service
        .uploadFileFromPath(
          'b.zip',
          { path: small.path, size: small.bytes.length },
          'application/zip'
        )
        .catch((error: unknown) => error);

      expect(credentialFailureOf(failure)).toBeNull();
      expect(isProviderBusy(failure)).toBe(true);
    } finally {
      drive.server.stop(true);
    }
  });

  test('an empty file is finished with a single empty request', async () => {
    const drive = fakeDrive();
    const empty = join(dir, 'empty.zip');
    await writeFile(empty, Buffer.alloc(0));
    try {
      const file = await drive.service.uploadFileFromPath(
        'e.zip',
        { path: empty, size: 0 },
        'application/zip'
      );

      expect(file.id).toBe('empty-1');
      expect(drive.requests.map((r) => r.range)).toEqual([null, 'bytes */0']);
    } finally {
      drive.server.stop(true);
    }
  });
});

describe('reading a file in parts', () => {
  test('a file shorter than its stated size is refused rather than padded', async () => {
    const read = async () => {
      for await (const _part of fileParts(small.path, small.bytes.length + 10)) {
      }
    };

    await expect(read()).rejects.toThrow('The file changed while it was being uploaded');
  });

  test('S3 refuses a file over the multipart limit before sending anything', async () => {
    const s3 = fakeS3();
    try {
      const huge = { ...params(small), size: 10_001 * UPLOAD_PART_BYTES };

      await expect(s3.provider.uploadFile(huge)).rejects.toThrow('too large');
      expect(s3.seen).toEqual([]);
    } finally {
      s3.server.stop(true);
    }
  });
});

describe('WebDAV uploads a backup file from disk', () => {
  const dav = startFakeWebDav();
  afterAll(() => dav.stop());

  test('the file is sent with its length and arrives whole', async () => {
    const provider = new WebDavProvider(
      { url: dav.url, username: dav.username },
      dav.password,
      ALLOW_PRIVATE
    );

    const ref = await provider.uploadFile(params(large));

    expect(ref.externalId).toBe('Backups/vroom-backup-1.zip');
    const put = dav.requests.find((r) => r.method === 'PUT');
    expect(put?.contentLength).toBe(String(large.bytes.length));
    const stored = dav.files.get(`${new URL(dav.url).pathname}Backups/vroom-backup-1.zip`);
    expect(stored && Buffer.from(stored).equals(large.bytes)).toBe(true);
  });

  test('a file whose size is not the stated size is refused before anything is sent', async () => {
    const provider = new WebDavProvider(
      { url: dav.url, username: dav.username },
      dav.password,
      ALLOW_PRIVATE
    );
    const before = dav.requests.length;

    await expect(
      provider.uploadFile({ ...params(large), fileName: 'cut.zip', size: 100 })
    ).rejects.toThrow('The file changed while it was being uploaded');
    expect(dav.requests.length).toBe(before);
  });
});
