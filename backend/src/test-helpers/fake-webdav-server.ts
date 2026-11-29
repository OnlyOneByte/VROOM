export interface FakeWebDav {
  url: string;
  username: string;
  password: string;
  files: Map<string, Uint8Array>;
  folders: Set<string>;
  requests: {
    method: string;
    path: string;
    authorization: string | null;
    contentLength: string | null;
  }[];
  stop: () => void;
}

const ROOT = '/dav/files/me/vroom/';

interface Entry {
  href: string;
  size?: number;
  folder: boolean;
}

function propstat(entry: Entry): string {
  const type = entry.folder
    ? '<d:resourcetype><d:collection/></d:resourcetype>'
    : `<d:resourcetype/><d:getcontentlength>${entry.size}</d:getcontentlength>`;
  return `<d:response><d:href>${entry.href}</d:href><d:propstat><d:prop>${type}<d:getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

function parentOf(path: string): string {
  const trimmed = path.replace(/\/$/, '');
  return `${trimmed.slice(0, trimmed.lastIndexOf('/'))}/`;
}

const asFolder = (path: string) => (path.endsWith('/') ? path : `${path}/`);
const status = (code: number) => new Response(null, { status: code });

type Handler = (path: string, req: Request, body: Uint8Array) => Response;

function handlers(files: Map<string, Uint8Array>, folders: Set<string>): Record<string, Handler> {
  const children = (folder: string): Entry[] => [
    ...[...folders]
      .filter((child) => child !== folder && parentOf(child) === folder)
      .map((child) => ({ href: encodeURI(child), folder: true })),
    ...[...files]
      .filter(([key]) => parentOf(key) === folder)
      .map(([key, value]) => ({ href: encodeURI(key), size: value.length, folder: false })),
  ];
  return {
    MKCOL: (path) => {
      const folder = asFolder(path);
      if (folders.has(folder)) return status(405);
      if (!folders.has(parentOf(folder))) return status(409);
      folders.add(folder);
      return status(201);
    },
    PUT: (path, _req, body) => {
      if (!folders.has(parentOf(path))) return status(409);
      files.set(path, body);
      return status(201);
    },
    GET: (path) => {
      const stored = files.get(path);
      return stored ? new Response(stored) : status(404);
    },
    DELETE: (path) => status(files.delete(path) ? 204 : 404),
    PROPFIND: (path, req) => {
      const folder = asFolder(path);
      if (!folders.has(folder)) return status(404);
      const entries = [
        { href: encodeURI(folder), folder: true },
        ...(req.headers.get('depth') === '1' ? children(folder) : []),
      ];
      return new Response(
        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${entries.map(propstat).join('')}</d:multistatus>`,
        { status: 207, headers: { 'content-type': 'application/xml; charset=utf-8' } }
      );
    },
  };
}

export function startFakeWebDav(): FakeWebDav {
  const username = 'me';
  const password = 'app-password-123';
  const expected = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>([ROOT]);
  const requests: FakeWebDav['requests'] = [];
  const byMethod = handlers(files, folders);

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      const authorization = req.headers.get('authorization');
      requests.push({
        method: req.method,
        path,
        authorization,
        contentLength: req.headers.get('content-length'),
      });
      if (authorization !== expected) return new Response('unauthorized', { status: 401 });
      if (!path.startsWith(ROOT)) return status(403);
      const handle = byMethod[req.method];
      if (!handle) return status(405);
      return handle(path, req, new Uint8Array(await req.arrayBuffer()));
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}${ROOT}`,
    username,
    password,
    files,
    folders,
    requests,
    stop: () => server.stop(true),
  };
}
