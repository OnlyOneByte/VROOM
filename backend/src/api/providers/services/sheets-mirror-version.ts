import { SyncError, SyncErrorCode } from '../../../errors';
import { backupVersionError } from '../../sync/backup-format';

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
  if (recordedVersion === null || backupVersionError(recordedVersion) === null) return null;
  return new SyncError(
    SyncErrorCode.CONFLICT_DETECTED,
    `This Google Sheets backup was written by a newer version of VROOM; update VROOM to keep it ` +
      `up to date. VROOM left the spreadsheet as it was (it records format ${recordedVersion}).`
  );
}
