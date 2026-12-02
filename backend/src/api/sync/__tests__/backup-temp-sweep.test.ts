import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXPORT_FOLDER_PREFIX,
  removeStaleBackupTemp,
  STAGING_PREFIX,
  UPLOAD_PREFIX,
} from '../temp-folders';

let systemTemp: string | undefined;
let privateTemp: string;

beforeEach(() => {
  systemTemp = process.env.TMPDIR;
  privateTemp = mkdtempSync(join(tmpdir(), 'sweep-test-'));
  process.env.TMPDIR = privateTemp;
});

afterEach(async () => {
  if (systemTemp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = systemTemp;
  await rm(privateTemp, { recursive: true, force: true });
});

describe('the startup sweep of backup temp folders', () => {
  test('removes the folders a backup or restore creates, and nothing else', async () => {
    expect(tmpdir()).toBe(privateTemp);
    const exportFolder = await mkdtemp(join(tmpdir(), EXPORT_FOLDER_PREFIX));
    const stagingFolder = await mkdtemp(join(tmpdir(), STAGING_PREFIX));
    const uploadFolder = await mkdtemp(join(tmpdir(), UPLOAD_PREFIX));
    await writeFile(join(uploadFolder, 'backup.zip'), 'half an upload');
    await writeFile(join(exportFolder, 'backup.zip'), 'partial');
    const backupFile = join(tmpdir(), `${EXPORT_FOLDER_PREFIX}u1-2026-01-01.zip`);
    const lookalike = join(tmpdir(), `${EXPORT_FOLDER_PREFIX}not-made-by-a-backup`);
    const unrelated = join(tmpdir(), 'vroom-other-AbC123');
    const fileWithFolderName = join(tmpdir(), `${EXPORT_FOLDER_PREFIX}Zz9Zz9`);
    await writeFile(fileWithFolderName, 'not a folder');
    await writeFile(backupFile, 'a downloaded backup');
    await mkdir(lookalike);
    await mkdir(unrelated);

    await removeStaleBackupTemp();

    expect(existsSync(exportFolder)).toBe(false);
    expect(existsSync(stagingFolder)).toBe(false);
    expect(existsSync(uploadFolder)).toBe(false);
    expect(existsSync(backupFile)).toBe(true);
    expect(existsSync(lookalike)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(fileWithFolderName)).toBe(true);
  });
});
