import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

describe('parseZipBackup zip-bomb guard', () => {
  test('rejects an archive whose uncompressed size exceeds the cap, before inflating', async () => {
    const { backupService } = await import('../backup');
    const { CONFIG } = await import('../../../config');
    const ZipArchive = (await import('../../../test-helpers/zip-archive')).ZipArchive;

    const bomb = new ZipArchive();
    bomb.addFile('metadata.json', Buffer.alloc(CONFIG.backup.maxUncompressedSize + 1));
    const bombBuffer = bomb.toBuffer();

    expect(bombBuffer.length).toBeLessThan(CONFIG.backup.maxFileSize);

    await expect(backupService.parseZipBackup(bombBuffer)).rejects.toThrow(
      /decompress|compression ratio|zip bomb/i
    );
  });

  test('a normal exported backup is under the cap and parses fine (control)', async () => {
    const created = await ctx.authed('POST', '/api/v1/vehicles', {
      make: 'Honda',
      model: 'Civic',
      year: 2021,
    });
    expect(created.status, await created.text()).toBeLessThan(300);

    const { backupService } = await import('../backup');
    const zip = await backupService.exportAsZip(ctx.user.id);

    const parsed = await backupService.parseZipBackup(zip);
    expect(parsed.vehicles).toHaveLength(1);
    expect(parsed.vehicles[0].make).toBe('Honda');
  });
});

describe('parseZipBackup compression-ratio guard', () => {
  test('rejects an entry whose compression ratio exceeds the cap, even when the total size is under the cap', async () => {
    const { backupService } = await import('../backup');
    const { CONFIG } = await import('../../../config');
    const ZipArchive = (await import('../../../test-helpers/zip-archive')).ZipArchive;

    const uncompressed = Math.floor(CONFIG.backup.maxUncompressedSize / 4);
    const bomb = new ZipArchive();
    bomb.addFile('metadata.json', Buffer.alloc(uncompressed));
    const buf = bomb.toBuffer();

    expect(uncompressed).toBeLessThan(CONFIG.backup.maxUncompressedSize);
    const entry = new ZipArchive(buf).getEntries()[0];
    expect(entry, 'the bomb has an entry').toBeDefined();
    expect((entry?.header.size ?? 0) / (entry?.header.compressedSize ?? 1)).toBeGreaterThan(
      CONFIG.backup.maxCompressionRatio
    );

    await expect(backupService.parseZipBackup(buf)).rejects.toThrow(/compression ratio|zip bomb/i);
  });

  test('a real exported backup compresses well within the ratio cap (control — no false positive)', async () => {
    await ctx.authed('POST', '/api/v1/vehicles', { make: 'Toyota', model: 'Camry', year: 2022 });
    const { backupService } = await import('../backup');
    const { CONFIG } = await import('../../../config');
    const ZipArchive = (await import('../../../test-helpers/zip-archive')).ZipArchive;

    const zip = await backupService.exportAsZip(ctx.user.id);
    for (const e of new ZipArchive(zip).getEntries()) {
      if (e.header.compressedSize > 0) {
        expect(e.header.size / e.header.compressedSize).toBeLessThan(
          CONFIG.backup.maxCompressionRatio
        );
      }
    }
    await expect(backupService.parseZipBackup(zip)).resolves.toBeDefined();
  });

  test('rejects an archive whose declared total is over the cap even at a normal ratio', async () => {
    const { backupService } = await import('../backup');
    const { CONFIG } = await import('../../../config');
    const { zipToBuffer } = await import('../../../utils/zip');

    const archive = Buffer.from(
      await zipToBuffer([{ name: 'metadata.json', data: Buffer.from('{}'), store: true }])
    );
    const declared = CONFIG.backup.maxUncompressedSize + 1;
    for (let i = 0; i + 4 <= archive.length; i++) {
      if (archive.readUInt32LE(i) !== 0x02014b50) continue;
      archive.writeUInt32LE(declared, i + 20);
      archive.writeUInt32LE(declared, i + 24);
    }

    await expect(backupService.parseZipBackup(archive)).rejects.toThrow(
      /too large when decompressed/
    );
  });
});
