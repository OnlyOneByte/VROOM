import { Readable } from 'node:stream';
import type { drive_v3 } from '@googleapis/drive';
import type { sheets_v4 } from '@googleapis/sheets';
import { GoogleDriveService } from '../api/providers/services/google-drive-service';
import type { GoogleSheetsClients } from '../api/providers/services/google-sheets-service';

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  webViewLink: string;
  size: number;
  content: Buffer;
  createdTime: string;
  modifiedTime: string;
}

interface FakePermission {
  id: string;
  type: string;
  role: string;
  emailAddress?: string;
}

interface FakeSpreadsheet {
  title: string;
  sheets: { sheetId: number; title: string }[];
  values: Map<string, (string | number | boolean)[][]>;
  valueInputOptions: Map<string, string | undefined>;
  nextSheetId: number;
}

interface FaultRule {
  method: string;
  error: Error;
  remaining: number;
  skip: number;
}

const EPOCH = new Date(0).toISOString();

export function idOf(file: { id: string } | undefined | null): string {
  if (!file) throw new Error('expected a fake Drive file/folder to exist, got none');
  return file.id;
}

export function googleApiError(
  code: number,
  message: string
): Error & { code: number; status: number } {
  const err = new Error(message) as Error & { code: number; status: number };
  err.code = code;
  err.status = code;
  return err;
}

const FAKE_STREAM_CHUNK = 64 * 1024;

export class FakeGoogleStore {
  files = new Map<string, FakeFile>();
  streamedChunks = 0;
  streamSignal: AbortSignal | undefined;
  permissions = new Map<string, FakePermission[]>();
  spreadsheets = new Map<string, FakeSpreadsheet>();
  private idCounter = 0;
  private faults: FaultRule[] = [];

  nextId(prefix: string): string {
    this.idCounter += 1;
    return `${prefix}-${this.idCounter}`;
  }

  injectFault(method: string, error: Error, times = 1, skip = 0): void {
    this.faults.push({ method, error, remaining: times, skip });
  }

  maybeFail(method: string): void {
    const rule = this.faults.find((f) => f.method === method && f.remaining > 0);
    if (!rule) return;
    if (rule.skip > 0) {
      rule.skip -= 1;
      return;
    }
    rule.remaining -= 1;
    throw rule.error;
  }

  seedFolder(name: string, parentId = ''): string {
    const id = this.nextId('folder');
    this.files.set(id, {
      id,
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: parentId ? [parentId] : [],
      trashed: false,
      webViewLink: `https://drive.google.com/drive/folders/${id}`,
      size: 0,
      content: Buffer.alloc(0),
      createdTime: EPOCH,
      modifiedTime: EPOCH,
    });
    return id;
  }

  seedFile(opts: { name: string; mimeType: string; parentId?: string; content?: Buffer }): string {
    const id = this.nextId('file');
    const content = opts.content ?? Buffer.alloc(0);
    this.files.set(id, {
      id,
      name: opts.name,
      mimeType: opts.mimeType,
      parents: opts.parentId ? [opts.parentId] : [],
      trashed: false,
      webViewLink: `https://drive.google.com/file/d/${id}/view`,
      size: content.length,
      content,
      createdTime: EPOCH,
      modifiedTime: EPOCH,
    });
    return id;
  }

  childrenOf(parentId: string): FakeFile[] {
    return [...this.files.values()].filter((f) => {
      if (f.trashed) return false;
      return parentId === '' ? f.parents.length === 0 : f.parents.includes(parentId);
    });
  }
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body);
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Buffer | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function toApiFile(f: FakeFile): drive_v3.Schema$File {
  return {
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    parents: f.parents,
    webViewLink: f.webViewLink,
    size: String(f.size),
    trashed: f.trashed,
    createdTime: f.createdTime,
    modifiedTime: f.modifiedTime,
  };
}

function matchesDriveQuery(f: FakeFile, q: string): boolean {
  if (f.trashed) return false;
  const nameMatch = q.match(/name='((?:\\.|[^'\\])*)'/);
  if (nameMatch) {
    const wanted = nameMatch[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    if (f.name !== wanted) return false;
  }
  const parentMatch = q.match(/'([^']+)' in parents/);
  if (parentMatch) {
    const atRoot = parentMatch[1] === 'root' && f.parents.length === 0;
    if (!atRoot && !f.parents.includes(parentMatch[1])) return false;
  }
  const mimeMatch = q.match(/mimeType='([^']+)'/);
  if (mimeMatch && f.mimeType !== mimeMatch[1]) return false;
  return true;
}

export function makeFakeDrive(store: FakeGoogleStore): drive_v3.Drive {
  const files = {
    list(params: drive_v3.Params$Resource$Files$List = {}) {
      store.maybeFail('files.list');
      let results = [...store.files.values()].filter((f) =>
        params.q ? matchesDriveQuery(f, params.q) : !f.trashed
      );
      if (params.orderBy === 'modifiedTime desc') {
        results = results.reverse();
      }
      const pageSize = params.pageSize ?? 1000;
      const start = params.pageToken ? Number(params.pageToken) : 0;
      const page = results.slice(start, start + pageSize);
      const nextStart = start + pageSize;
      const nextPageToken = nextStart < results.length ? String(nextStart) : undefined;
      return Promise.resolve({
        data: { files: page.map(toApiFile), nextPageToken },
      });
    },

    async create(params: drive_v3.Params$Resource$Files$Create = {}) {
      store.maybeFail('files.create');
      const body = (params.requestBody ?? {}) as drive_v3.Schema$File;
      const media = params.media as { mimeType?: string; body?: unknown } | undefined;
      const content = media?.body ? await streamToBuffer(media.body) : Buffer.alloc(0);
      const id = store.nextId(
        body.mimeType === 'application/vnd.google-apps.folder' ? 'folder' : 'file'
      );
      const file: FakeFile = {
        id,
        name: body.name ?? 'untitled',
        mimeType: body.mimeType ?? media?.mimeType ?? 'application/octet-stream',
        parents: body.parents ?? [],
        trashed: false,
        webViewLink:
          body.mimeType === 'application/vnd.google-apps.folder'
            ? `https://drive.google.com/drive/folders/${id}`
            : `https://drive.google.com/file/d/${id}/view`,
        size: content.length,
        content,
        createdTime: EPOCH,
        modifiedTime: EPOCH,
      };
      store.files.set(id, file);
      return { data: toApiFile(file) };
    },

    update(params: drive_v3.Params$Resource$Files$Update = {}) {
      store.maybeFail('files.update');
      const file = params.fileId ? store.files.get(params.fileId) : undefined;
      if (!file) return Promise.reject(googleApiError(404, `File not found: ${params.fileId}`));
      const body = (params.requestBody ?? {}) as drive_v3.Schema$File;
      if (body.name) file.name = body.name;
      if (params.removeParents) {
        const toRemove = params.removeParents.split(',');
        file.parents = file.parents.filter((p) => !toRemove.includes(p));
      }
      if (params.addParents) file.parents.push(...params.addParents.split(','));
      return Promise.resolve({ data: toApiFile(file) });
    },

    delete(params: drive_v3.Params$Resource$Files$Delete = {}) {
      store.maybeFail('files.delete');
      if (params.fileId) store.files.delete(params.fileId);
      return Promise.resolve({ data: {} });
    },

    get(
      params: drive_v3.Params$Resource$Files$Get = {},
      opts?: { responseType?: string; signal?: AbortSignal }
    ) {
      store.maybeFail('files.get');
      const file = params.fileId ? store.files.get(params.fileId) : undefined;
      if (!file) return Promise.reject(googleApiError(404, `File not found: ${params.fileId}`));
      if (params.alt === 'media' && opts?.responseType === 'stream') {
        store.streamedChunks = 0;
        store.streamSignal = opts.signal;
        const chunks = (function* () {
          for (let at = 0; at < file.content.length; at += FAKE_STREAM_CHUNK) {
            store.streamedChunks++;
            yield file.content.subarray(at, at + FAKE_STREAM_CHUNK);
          }
        })();
        return Promise.resolve({ data: Readable.from(chunks) });
      }
      if (params.alt === 'media') {
        const ab = file.content.buffer.slice(
          file.content.byteOffset,
          file.content.byteOffset + file.content.byteLength
        );
        return Promise.resolve({ data: ab });
      }
      return Promise.resolve({ data: toApiFile(file) });
    },
  };

  const permissions = {
    list(params: drive_v3.Params$Resource$Permissions$List = {}) {
      store.maybeFail('permissions.list');
      return Promise.resolve({
        data: { permissions: store.permissions.get(params.fileId ?? '') ?? [] },
      });
    },
    create(params: drive_v3.Params$Resource$Permissions$Create = {}) {
      store.maybeFail('permissions.create');
      const body = (params.requestBody ?? {}) as drive_v3.Schema$Permission;
      const perm: FakePermission = {
        id: store.nextId('perm'),
        type: body.type ?? 'user',
        role: body.role ?? 'reader',
        emailAddress: body.emailAddress ?? undefined,
      };
      const existing = store.permissions.get(params.fileId ?? '') ?? [];
      existing.push(perm);
      store.permissions.set(params.fileId ?? '', existing);
      return Promise.resolve({ data: perm });
    },
  };

  return { files, permissions } as unknown as drive_v3.Drive;
}

function lastColumnOfRange(range: string): number | null {
  const bang = range.lastIndexOf('!');
  if (bang === -1) return null;
  const end =
    range
      .slice(bang + 1)
      .split(':')
      .pop() ?? '';
  const letters = end.replace(/\d+$/, '');
  if (!/^[A-Z]+$/.test(letters)) {
    throw googleApiError(400, `Unable to parse range: ${range}`);
  }
  return [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
}

function sheetTitleFromRange(range: string): string {
  const bang = range.lastIndexOf('!');
  return bang === -1 ? range : range.slice(0, bang);
}

function applyAddSheet(ss: FakeSpreadsheet, req: sheets_v4.Schema$AddSheetRequest): void {
  const title = req.properties?.title;
  if (title && !ss.sheets.some((s) => s.title === title)) {
    ss.sheets.push({ sheetId: ss.nextSheetId, title });
    ss.nextSheetId += 1;
  }
}

function applyDeleteSheet(ss: FakeSpreadsheet, req: sheets_v4.Schema$DeleteSheetRequest): void {
  const id = req.sheetId;
  if (id === undefined || id === null) return;
  const sheet = ss.sheets.find((s) => s.sheetId === id);
  if (!sheet) return;
  ss.values.delete(sheet.title);
  ss.valueInputOptions.delete(sheet.title);
  ss.sheets = ss.sheets.filter((s) => s.sheetId !== id);
}

function applyRenameSheet(
  ss: FakeSpreadsheet,
  req: sheets_v4.Schema$UpdateSheetPropertiesRequest
): void {
  const id = req.properties?.sheetId;
  if (id === undefined || id === null) return;
  const sheet = ss.sheets.find((s) => s.sheetId === id);
  if (!sheet) return;

  const newTitle = req.properties?.title;
  if (newTitle && sheet.title !== newTitle) {
    const grid = ss.values.get(sheet.title);
    const opt = ss.valueInputOptions.get(sheet.title);
    ss.values.delete(sheet.title);
    ss.valueInputOptions.delete(sheet.title);
    if (grid !== undefined) ss.values.set(newTitle, grid);
    if (opt !== undefined) ss.valueInputOptions.set(newTitle, opt);
    sheet.title = newTitle;
  }

  const index = req.properties?.index;
  if (index !== undefined && index !== null) {
    ss.sheets = ss.sheets.filter((s) => s.sheetId !== id);
    ss.sheets.splice(index, 0, sheet);
  }
}

function applyBatchRequests(ss: FakeSpreadsheet, requests: sheets_v4.Schema$Request[]): void {
  for (const req of requests) {
    if (req.addSheet) applyAddSheet(ss, req.addSheet);
    else if (req.deleteSheet) applyDeleteSheet(ss, req.deleteSheet);
    else if (req.updateSheetProperties) applyRenameSheet(ss, req.updateSheetProperties);
  }
}

export function makeFakeSheets(store: FakeGoogleStore): sheets_v4.Sheets {
  const spreadsheets = {
    create(params: sheets_v4.Params$Resource$Spreadsheets$Create = {}) {
      store.maybeFail('spreadsheets.create');
      const body = (params.requestBody ?? {}) as sheets_v4.Schema$Spreadsheet;
      const title = body.properties?.title ?? 'Untitled';
      const sheets = (body.sheets ?? []).map((s, i) => ({
        sheetId: i,
        title: s.properties?.title ?? `Sheet${i}`,
      }));
      const id = store.nextId('spreadsheet');
      const nextSheetId = sheets.length;
      store.files.set(id, {
        id,
        name: title,
        mimeType: 'application/vnd.google-apps.spreadsheet',
        parents: ['root'],
        trashed: false,
        webViewLink: `https://docs.google.com/spreadsheets/d/${id}`,
        size: 0,
        content: Buffer.alloc(0),
        createdTime: EPOCH,
        modifiedTime: EPOCH,
      });
      store.spreadsheets.set(id, {
        title,
        sheets,
        values: new Map(),
        valueInputOptions: new Map(),
        nextSheetId,
      });
      return Promise.resolve({
        data: {
          spreadsheetId: id,
          properties: { title },
          sheets: sheets.map((s) => ({ properties: { sheetId: s.sheetId, title: s.title } })),
        },
      });
    },

    get(params: sheets_v4.Params$Resource$Spreadsheets$Get = {}) {
      store.maybeFail('spreadsheets.get');
      const ss = params.spreadsheetId ? store.spreadsheets.get(params.spreadsheetId) : undefined;
      if (!ss)
        return Promise.reject(
          googleApiError(404, `Spreadsheet not found: ${params.spreadsheetId}`)
        );
      return Promise.resolve({
        data: {
          spreadsheetId: params.spreadsheetId,
          properties: { title: ss.title },
          sheets: ss.sheets.map((s) => ({ properties: { sheetId: s.sheetId, title: s.title } })),
        },
      });
    },

    batchUpdate(params: sheets_v4.Params$Resource$Spreadsheets$Batchupdate = {}) {
      store.maybeFail('spreadsheets.batchUpdate');
      const ss = params.spreadsheetId ? store.spreadsheets.get(params.spreadsheetId) : undefined;
      if (!ss)
        return Promise.reject(
          googleApiError(404, `Spreadsheet not found: ${params.spreadsheetId}`)
        );
      applyBatchRequests(ss, (params.requestBody?.requests ?? []) as sheets_v4.Schema$Request[]);
      return Promise.resolve({ data: {} });
    },

    values: {
      clear(params: sheets_v4.Params$Resource$Spreadsheets$Values$Clear = {}) {
        store.maybeFail('spreadsheets.values.clear');
        const ss = params.spreadsheetId ? store.spreadsheets.get(params.spreadsheetId) : undefined;
        if (ss && params.range) ss.values.delete(sheetTitleFromRange(params.range));
        return Promise.resolve({ data: {} });
      },
      update(params: sheets_v4.Params$Resource$Spreadsheets$Values$Update = {}) {
        store.maybeFail('spreadsheets.values.update');
        const ss = params.spreadsheetId ? store.spreadsheets.get(params.spreadsheetId) : undefined;
        if (ss && params.range) {
          const title = sheetTitleFromRange(params.range);
          const values = (params.requestBody?.values ?? []) as (string | number | boolean)[][];
          const width = lastColumnOfRange(params.range);
          if (width !== null && values.some((row) => row.length > width)) {
            return Promise.reject(
              googleApiError(
                400,
                `Requested writing within range ${params.range}, but tried writing past it`
              )
            );
          }
          ss.values.set(title, values);
          ss.valueInputOptions.set(title, params.valueInputOption ?? undefined);
        }
        return Promise.resolve({ data: { updatedCells: 0 } });
      },
      get(params: sheets_v4.Params$Resource$Spreadsheets$Values$Get = {}) {
        store.maybeFail('spreadsheets.values.get');
        const ss = params.spreadsheetId ? store.spreadsheets.get(params.spreadsheetId) : undefined;
        if (!ss || !params.range) return Promise.resolve({ data: { values: [] } });
        const title = sheetTitleFromRange(params.range);
        if (!ss.sheets.some((s) => s.title === title)) {
          return Promise.reject(googleApiError(400, `Unable to parse range: ${params.range}`));
        }
        const width = lastColumnOfRange(params.range);
        const values = ss.values.get(title) ?? [];
        return Promise.resolve({
          data: { values: width === null ? values : values.map((row) => row.slice(0, width)) },
        });
      },
    },
  };

  return { spreadsheets } as unknown as sheets_v4.Sheets;
}

export function makeFakeSheetsClients(store: FakeGoogleStore): GoogleSheetsClients {
  return {
    sheets: makeFakeSheets(store),
    driveService: new GoogleDriveService('fake-refresh-token', makeFakeDrive(store)),
  };
}
