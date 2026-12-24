import { describe, expect, test } from 'bun:test';

async function countRmwUpdates(relPath: string): Promise<number> {
  const src = await Bun.file(`${import.meta.dir}/../../../${relPath}`).text();
  return (src.match(/repos\(\)\.preferences\.update\(/g) ?? []).length;
}

describe('userPreferences RMW inventory', () => {
  test('settings PUT keeps exactly one read-modify-write update', async () => {
    expect(await countRmwUpdates('api/settings/routes.ts')).toBe(1);
  });

  test('providers routes keep no read-modify-write update', async () => {
    expect(await countRmwUpdates('api/providers/routes.ts')).toBe(0);
  });

  test('storage config updates read the preferences only after locking them', async () => {
    const src = await Bun.file(`${import.meta.dir}/../../providers/storage-config.ts`).text();
    expect(await countRmwUpdates('api/providers/storage-config.ts')).toBe(3);
    expect(src.match(/heldPreferences\(/g)?.length).toBe(4);
    expect(src).not.toMatch(/preferences\.getOrCreate\([^)]*\);\n\s*if \(!prefs/);
  });

  test('backup orchestrator has no read-modify-write update', async () => {
    expect(await countRmwUpdates('api/sync/backup-orchestrator.ts')).toBe(0);
  });

  test('cleanupBackupConfig uses the atomic mergeJsonField, not a read-modify-write update', async () => {
    const src = await Bun.file(`${import.meta.dir}/../../providers/routes.ts`).text();
    const start = src.indexOf('async function cleanupBackupConfig');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, start + 600);
    expect(body).toContain("mergeJsonField(userId, 'backupConfig'");
    expect(body).not.toMatch(/repos\(\)\.preferences\.update\([^)]*backupConfig/);
  });
});
