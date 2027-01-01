import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { GoogleDriveService } from '../api/providers/services/google-drive-service';
import { GooglePhotosService } from '../api/providers/services/google-photos-service';
import { GoogleSheetsService } from '../api/providers/services/google-sheets-service';
import { CONFIG } from '../config';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const placeholder = (label: string) => ['fake', label].join('-');
const STORED_GRANT = placeholder('refresh');

interface SeenRequest {
  url: URL;
  method: string;
  authorization: string | null;
  form: URLSearchParams | null;
}

interface TransportOptions {
  tokenExpiresIn?: number;
  rejectFirstTokens?: number;
  api: (url: URL) => { status: number; body: unknown };
}

const CLIENT_ID = placeholder('client-id');
const CLIENT_CREDENTIAL = placeholder('client');
const issuedAccess = (n: number) => placeholder(`access-${n}`);
const BEARER_SCHEME = 'Bearer';
const bearerFor = (n: number) => [BEARER_SCHEME, issuedAccess(n)].join(' ');
const realFetch = globalThis.fetch;
const auth = CONFIG.auth as { googleClientId?: string; googleClientSecret?: string };
const configuredAuth = { ...auth };

beforeAll(() => {
  auth.googleClientId = CLIENT_ID;
  auth.googleClientSecret = CLIENT_CREDENTIAL;
});

afterAll(() => {
  Object.assign(auth, configuredAuth);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubGoogle(options: TransportOptions): SeenRequest[] {
  const seen: SeenRequest[] = [];
  let issued = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const authorization = new Headers(init?.headers).get('authorization');
    const isToken = url.href === TOKEN_URL;
    const form = isToken ? new URLSearchParams(String(init?.body ?? '')) : null;
    seen.push({ url, method, authorization, form });
    if (isToken) {
      issued += 1;
      return json(200, {
        access_token: issuedAccess(issued),
        token_type: BEARER_SCHEME,
        ...(options.tokenExpiresIn !== undefined && { expires_in: options.tokenExpiresIn }),
      });
    }
    const accepted =
      issued > (options.rejectFirstTokens ?? 0) && authorization === bearerFor(issued);
    if (!accepted) {
      return json(401, { error: { code: 401, message: 'Request had invalid credentials' } });
    }
    const { status, body } = options.api(url);
    return json(status, body);
  }) as typeof fetch;
  return seen;
}

function tokenRequests(seen: SeenRequest[]): SeenRequest[] {
  return seen.filter((request) => request.url.href === TOKEN_URL);
}

function apiRequests(seen: SeenRequest[]): SeenRequest[] {
  return seen.filter((request) => request.url.href !== TOKEN_URL);
}

function expectRefreshGrant(request: SeenRequest | undefined): void {
  expect(request?.method).toBe('POST');
  expect(request?.form?.get('grant_type')).toBe('refresh_token');
  expect(request?.form?.get('refresh_token')).toBe(STORED_GRANT);
  expect(request?.form?.get('client_id')).toBe(CLIENT_ID);
  expect(request?.form?.get('client_secret')).toBe(CLIENT_CREDENTIAL);
}

const SPREADSHEET = {
  spreadsheetId: 'sheet-1',
  properties: { title: 'VROOM Data - Demo' },
  sheets: [{ properties: { sheetId: 7, title: 'Vehicles' } }],
};

function sheetsApi(url: URL) {
  if (
    url.origin === 'https://sheets.googleapis.com' &&
    url.pathname === '/v4/spreadsheets/sheet-1'
  ) {
    return { status: 200, body: SPREADSHEET };
  }
  return { status: 404, body: { error: { code: 404, message: 'Not found' } } };
}

function driveApi(url: URL) {
  if (url.origin === 'https://www.googleapis.com' && url.pathname === '/drive/v3/files/file-1') {
    return { status: 200, body: { id: 'file-1', size: '2048', trashed: false } };
  }
  return { status: 404, body: { error: { code: 404, message: 'File not found' } } };
}

describe('Google SDK wiring in the real service constructors', () => {
  test('Sheets refreshes the stored token and sends it on the spreadsheet read', async () => {
    const seen = stubGoogle({ tokenExpiresIn: 3600, api: sheetsApi });

    const info = await new GoogleSheetsService(STORED_GRANT).getSpreadsheetInfo('sheet-1');

    expect(info).toEqual({
      id: 'sheet-1',
      name: 'VROOM Data - Demo',
      webViewLink: 'https://docs.google.com/spreadsheets/d/sheet-1',
      sheets: [{ id: 7, title: 'Vehicles' }],
    });
    expect(tokenRequests(seen)).toHaveLength(1);
    expectRefreshGrant(tokenRequests(seen)[0]);
    const [read] = apiRequests(seen);
    expect(apiRequests(seen)).toHaveLength(1);
    expect(read?.method).toBe('GET');
    expect(read?.url.pathname).toBe('/v4/spreadsheets/sheet-1');
    expect(read?.url.searchParams.get('fields')).toBe('spreadsheetId,properties,sheets.properties');
    expect(read?.authorization).toBe(bearerFor(1));
  });

  test('Sheets refreshes again and retries once when a token without expiry is rejected', async () => {
    const seen = stubGoogle({ rejectFirstTokens: 1, api: sheetsApi });

    const info = await new GoogleSheetsService(STORED_GRANT).getSpreadsheetInfo('sheet-1');

    expect(info.id).toBe('sheet-1');
    expect(tokenRequests(seen)).toHaveLength(2);
    tokenRequests(seen).forEach(expectRefreshGrant);
    expect(apiRequests(seen).map((request) => request.authorization)).toEqual([
      bearerFor(1),
      bearerFor(2),
    ]);
  });

  test('Drive refreshes the stored token and sends it on the file read', async () => {
    const seen = stubGoogle({ tokenExpiresIn: 3600, api: driveApi });

    const size = await new GoogleDriveService(STORED_GRANT).getFileSize('file-1');

    expect(size).toBe(2048);
    expect(tokenRequests(seen)).toHaveLength(1);
    expectRefreshGrant(tokenRequests(seen)[0]);
    const [read] = apiRequests(seen);
    expect(apiRequests(seen)).toHaveLength(1);
    expect(read?.method).toBe('GET');
    expect(read?.url.pathname).toBe('/drive/v3/files/file-1');
    expect(read?.url.searchParams.get('fields')).toBe('size');
    expect(read?.authorization).toBe(bearerFor(1));
  });

  test('Drive surfaces an API error status from the SDK', async () => {
    stubGoogle({ tokenExpiresIn: 3600, api: driveApi });
    const service = new GoogleDriveService(STORED_GRANT);

    await expect(service.getFileSize('missing')).rejects.toMatchObject({ status: 404 });
    expect(await service.folderExists('missing')).toBe(false);
    expect(await service.folderExists('file-1')).toBe(true);
  });

  test('Photos refreshes the stored token and sends it on the album list', async () => {
    const seen = stubGoogle({
      tokenExpiresIn: 3600,
      api: (url) =>
        url.origin === 'https://photoslibrary.googleapis.com' && url.pathname === '/v1/albums'
          ? { status: 200, body: { albums: [] } }
          : { status: 404, body: {} },
    });

    expect(await new GooglePhotosService(STORED_GRANT).healthCheck()).toBe(true);

    expect(tokenRequests(seen)).toHaveLength(1);
    expectRefreshGrant(tokenRequests(seen)[0]);
    const [list] = apiRequests(seen);
    expect(list?.url.pathname).toBe('/v1/albums');
    expect(list?.authorization).toBe(bearerFor(1));
  });
});
