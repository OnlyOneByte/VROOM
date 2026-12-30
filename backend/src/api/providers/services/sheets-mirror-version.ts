import type { sheets_v4 } from 'googleapis';
import { SyncError, SyncErrorCode } from '../../../errors';
import { isNewerMajorVersion } from '../../sync/backup-format';

export const NEWER_MIRROR_MESSAGE =
  'This Google Sheets backup was written by a newer version of VROOM; update VROOM to keep it ' +
  'up to date. VROOM left the spreadsheet as it was.';

export function formatSheetCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function parseSheetRows(
  sheetData: (string | number | boolean)[][]
): Record<string, unknown>[] {
  if (sheetData.length === 0) return [];

  const headers = sheetData[0] as string[];
  const rows = sheetData.slice(1);

  return rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < headers.length; i++) {
      const cell = row[i];
      obj[headers[i]] = cell === undefined || cell === '' ? null : String(cell);
    }
    return obj;
  });
}

export function recordedMirrorVersion(
  metadataGrid: (string | number | boolean)[][]
): string | null {
  const [written] = parseSheetRows(metadataGrid);
  const version = written?.version;
  return version == null ? null : String(version);
}

export function newerMirrorError(recordedVersion: string | null): SyncError | null {
  if (!isNewerMajorVersion(recordedVersion ?? undefined)) return null;
  return new SyncError(SyncErrorCode.CONFLICT_DETECTED, NEWER_MIRROR_MESSAGE);
}

export function tabSwapRequests(
  titles: string[],
  stagingSuffix: string,
  idByTitle: Map<string, number>
): sheets_v4.Schema$Request[] {
  const requests: sheets_v4.Schema$Request[] = [];
  for (const title of titles) {
    const oldId = idByTitle.get(title);
    if (oldId !== undefined) {
      requests.push({ deleteSheet: { sheetId: oldId } });
    }
  }
  titles.forEach((title, index) => {
    const stagingId = idByTitle.get(`${title}${stagingSuffix}`);
    if (stagingId !== undefined) {
      requests.push({
        updateSheetProperties: {
          properties: { sheetId: stagingId, title, index },
          fields: 'title,index',
        },
      });
    }
  });
  return requests;
}
