import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const STAGING_PREFIX = 'vroom-restore-';
export const EXPORT_FOLDER_PREFIX = 'vroom-backup-';
export const UPLOAD_PREFIX = 'vroom-upload-';

const STALE_TEMP_FOLDER = new RegExp(
  `^(${STAGING_PREFIX}|${EXPORT_FOLDER_PREFIX}|${UPLOAD_PREFIX})[A-Za-z0-9]{6}$`
);

export async function removeStaleBackupTemp(): Promise<void> {
  for (const entry of await readdir(tmpdir(), { withFileTypes: true })) {
    if (entry.isDirectory() && STALE_TEMP_FOLDER.test(entry.name)) {
      await rm(join(tmpdir(), entry.name), { recursive: true, force: true });
    }
  }
}
