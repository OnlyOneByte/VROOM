import { randomUUID } from 'node:crypto';
import { ValidationError } from '../../../../errors';
import {
  EndpointNotAllowedError,
  fetchOutbound,
  type PrivateEndpointPolicy,
} from '../../../../utils/outbound-url';
import { assertSafeStoragePath } from '../../../../utils/paths';
import { OPERATION_TIMEOUTS } from '../../../../utils/timeout';
import {
  credentialFailureOf,
  type DownloadOptions,
  type FileUploadParams,
  isMissingObject,
  isProviderBusy,
  ProviderConfigError,
  readWithinSize,
  type StorageFileInfo,
  type StorageProvider,
  type StorageRef,
  storedFileName,
  transferTimeoutMs,
  type UploadParams,
} from './storage-provider';

export interface WebDavConfig {
  url: string;
  username: string;
}

export class WebDavError extends Error {
  readonly response: { status: number };

  constructor(method: string, status: number) {
    super(`WebDAV ${method} failed with HTTP ${status}`);
    this.name = 'WebDavError';
    this.response = { status };
  }
}

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>';

function segmentsOf(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function tagText(xml: string, name: string): string | undefined {
  return new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([^<]*)</(?:[\\w-]+:)?${name}>`, 'i').exec(
    xml
  )?.[1];
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function parseMultistatus(
  xml: string
): { href: string; collection: boolean; size: number; lastModified: string }[] {
  const responses = xml.match(/<(?:[\w-]+:)?response\b[\s\S]*?<\/(?:[\w-]+:)?response>/gi) ?? [];
  return responses.flatMap((block) => {
    const href = tagText(block, 'href');
    if (!href) return [];
    const modified = tagText(block, 'getlastmodified');
    const date = modified ? new Date(modified) : new Date(0);
    return [
      {
        href: decodeXml(href.trim()),
        collection: /<(?:[\w-]+:)?collection\b/i.test(block),
        size: Number(tagText(block, 'getcontentlength') ?? 0) || 0,
        lastModified: (Number.isNaN(date.getTime()) ? new Date(0) : date).toISOString(),
      },
    ];
  });
}

export class WebDavProvider implements StorageProvider {
  readonly type = 'webdav';
  private readonly base: URL;
  private readonly authorization: string;

  constructor(
    config: WebDavConfig,
    password: string,
    private readonly outbound: PrivateEndpointPolicy
  ) {
    this.base = new URL(config.url.endsWith('/') ? config.url : `${config.url}/`);
    this.authorization = `Basic ${Buffer.from(`${config.username}:${password}`).toString('base64')}`;
  }

  upload(params: UploadParams): Promise<StorageRef> {
    return this.put(params, params.buffer, params.buffer.length);
  }

  async uploadFile(params: FileUploadParams): Promise<StorageRef> {
    const file = Bun.file(params.filePath);
    if (file.size !== params.size) {
      throw new Error('The file changed while it was being uploaded');
    }
    return this.put(params, file, params.size);
  }

  private async put(
    params: Omit<UploadParams, 'buffer'>,
    body: Buffer | Blob,
    size: number
  ): Promise<StorageRef> {
    assertSafeStoragePath(params.pathHint);
    assertSafeStoragePath(params.rawPath);
    const folder = params.rawPath
      ? segmentsOf(params.rawPath)
      : [...segmentsOf(params.pathHint), params.entityType, params.entityId];
    const fileName = storedFileName(params.fileName);
    const name = params.rawPath ? fileName : `${randomUUID()}-${fileName}`;
    await this.ensureFolder(folder);
    const key = [...folder, name].join('/');
    const res = await this.send('PUT', key, {
      body,
      headers: { 'content-type': params.mimeType },
      timeoutMs: transferTimeoutMs(size),
    });
    await res.body?.cancel();
    return { providerType: this.type, externalId: key };
  }

  async download(ref: StorageRef, options?: DownloadOptions): Promise<Buffer> {
    const res = await this.send('GET', ref.externalId, {
      timeoutMs: transferTimeoutMs(options?.maxBytes ?? 0),
    });
    if (!res.body) return Buffer.alloc(0);
    if (options?.maxBytes === undefined) return Buffer.from(await res.arrayBuffer());
    const declared = Number(res.headers.get('content-length') ?? '') || undefined;
    const body = res.body as unknown as AsyncIterable<Uint8Array>;
    return readWithinSize(body, declared, options, () => void res.body?.cancel());
  }

  async delete(ref: StorageRef): Promise<void> {
    try {
      const res = await this.send('DELETE', ref.externalId);
      await res.body?.cancel();
    } catch (error) {
      if (!isMissingObject(error)) throw error;
    }
  }

  async getExternalUrl(): Promise<string | null> {
    return null;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await this.send('PROPFIND', '', {
        body: PROPFIND_BODY,
        headers: { depth: '0', 'content-type': 'application/xml' },
      });
      await res.body?.cancel();
      return true;
    } catch (error) {
      const credentialFailure = credentialFailureOf(error);
      if (credentialFailure) throw credentialFailure;
      if (isProviderBusy(error)) throw error;
      if (error instanceof EndpointNotAllowedError) throw error;
      if (isMissingObject(error)) {
        throw new ProviderConfigError(
          "The WebDAV folder doesn't exist. Check the URL, then test again."
        );
      }
      return false;
    }
  }

  async list(folderPath: string): Promise<StorageFileInfo[]> {
    assertSafeStoragePath(folderPath);
    const folder = segmentsOf(folderPath);
    let res: Response;
    try {
      res = await this.send('PROPFIND', folder.length ? `${folder.join('/')}/` : '', {
        body: PROPFIND_BODY,
        headers: { depth: '1', 'content-type': 'application/xml' },
      });
    } catch (error) {
      if (isMissingObject(error)) return [];
      throw error;
    }
    const prefix = folder.length ? `${folder.join('/')}/` : '';
    return parseMultistatus(await res.text()).flatMap((entry) => {
      if (entry.collection) return [];
      const key = this.keyOf(entry.href);
      if (key === null || !key.startsWith(prefix) || key.slice(prefix.length).includes('/')) {
        return [];
      }
      const name = key.slice(prefix.length);
      return [
        {
          key,
          name,
          size: entry.size,
          createdTime: entry.lastModified,
          lastModified: entry.lastModified,
        },
      ];
    });
  }

  private keyOf(href: string): string | null {
    let path: string;
    try {
      path = decodeURIComponent(new URL(href, this.base).pathname);
    } catch {
      return null;
    }
    const basePath = decodeURIComponent(this.base.pathname);
    return path.startsWith(basePath) ? path.slice(basePath.length) : null;
  }

  private urlOf(key: string): string {
    const segments = segmentsOf(key);
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      throw new ValidationError('Path traversal not allowed');
    }
    const encoded = segments.map(encodeURIComponent).join('/');
    const trailing = key.endsWith('/') && encoded ? '/' : '';
    return new URL(`${encoded}${trailing}`, this.base).toString();
  }

  private async ensureFolder(segments: string[]): Promise<void> {
    for (let i = 1; i <= segments.length; i++) {
      const res = await this.raw('MKCOL', `${segments.slice(0, i).join('/')}/`);
      await res.body?.cancel();
      if (res.status === 201 || res.status === 405) continue;
      throw new WebDavError('MKCOL', res.status);
    }
  }

  private async send(
    method: string,
    key: string,
    options: {
      body?: Buffer | Blob | string;
      headers?: Record<string, string>;
      timeoutMs?: number;
    } = {}
  ): Promise<Response> {
    const res = await this.raw(method, key, options);
    if (res.status >= 200 && res.status < 300) return res;
    await res.body?.cancel();
    throw new WebDavError(method, res.status);
  }

  private raw(
    method: string,
    key: string,
    options: {
      body?: Buffer | Blob | string;
      headers?: Record<string, string>;
      timeoutMs?: number;
    } = {}
  ): Promise<Response> {
    return fetchOutbound(
      this.urlOf(key),
      {
        method,
        body: options.body,
        headers: { ...options.headers, authorization: this.authorization },
        signal: AbortSignal.timeout(options.timeoutMs ?? OPERATION_TIMEOUTS.DOWNLOAD),
      },
      'WebDAV URL',
      this.outbound
    );
  }
}
