import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXPORT_FOLDER_PREFIX, removeStaleBackupTemp } from '../restore-photos';

const kept: string[] = [];

afterEach(async () => {
  for (const path of kept.splice(0)) await rm(path, { recursive: true, force: true });
});

describe('the startup sweep of backup temp folders', () => {
  test('removes the folders a backup or restore creates, and nothing else', async () => {
    const exportFolder = await mkdtemp(join(tmpdir(), EXPORT_FOLDER_PREFIX));
    const stagingFolder = await mkdtemp(join(tmpdir(), 'vroom-restore-'));
    await writeFile(join(exportFolder, 'backup.zip'), 'partial');
    const backupFile = join(tmpdir(), `${EXPORT_FOLDER_PREFIX}u1-2026-01-01.zip`);
    const lookalike = join(tmpdir(), `${EXPORT_FOLDER_PREFIX}not-made-by-a-backup`);
    const unrelated = join(tmpdir(), 'vroom-other-AbC123');
    const fileWithFolderName = join(tmpdir(), `${EXPORT_FOLDER_PREFIX}Zz9Zz9`);
    await writeFile(fileWithFolderName, 'not a folder');
    await writeFile(backupFile, 'a downloaded backup');
    await mkdir(lookalike);
    await mkdir(unrelated);
    kept.push(backupFile, lookalike, unrelated, fileWithFolderName);

    await removeStaleBackupTemp();

    expect(existsSync(exportFolder)).toBe(false);
    expect(existsSync(stagingFolder)).toBe(false);
    expect(existsSync(backupFile)).toBe(true);
    expect(existsSync(lookalike)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(fileWithFolderName)).toBe(true);
  });
});
