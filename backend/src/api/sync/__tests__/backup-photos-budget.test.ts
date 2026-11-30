import { describe, expect, mock, test } from 'bun:test';
import type { Photo } from '../../../db/schema';
import { type PhotoExportReport, photoEntries } from '../backup-photos';

function photo(id: string, day: number, fileSize: number): Photo {
  return {
    id,
    mimeType: 'image/jpeg',
    fileSize,
    createdAt: new Date(Date.UTC(2026, 0, day)),
  } as Photo;
}

async function run(photos: Photo[], budget: number, failing = new Set<string>()) {
  const report: PhotoExportReport = { files: [], leftOut: { overBudget: 0, unreadable: 0 } };
  const names: string[] = [];
  const read = async (p: Photo) => {
    if (failing.has(p.id)) throw new Error('unreachable');
    return Buffer.alloc(p.fileSize, 1);
  };
  for await (const entry of photoEntries(photos, budget, report, read)) {
    expect(entry.store).toBe(true);
    names.push(entry.name);
  }
  return { names, report };
}

describe('photos in a backup', () => {
  test('the newest are kept first, and everything older than the first that does not fit is left out', async () => {
    const photos = [photo('old', 1, 40), photo('new', 3, 40), photo('mid', 2, 40)];

    const { names, report } = await run(photos, 100);

    expect(names).toEqual(['photos/new.jpg', 'photos/mid.jpg']);
    expect(report.leftOut).toEqual({ overBudget: 1, unreadable: 0 });
    expect(report.files.map((f) => f.size)).toEqual([40, 40]);
  });

  test('photos taken at the same moment keep a fixed order', async () => {
    const { names } = await run([photo('b', 1, 1), photo('a', 1, 1)], 10);

    expect(names).toEqual(['photos/a.jpg', 'photos/b.jpg']);
  });

  test('an unreadable photo is counted and does not use the budget', async () => {
    const photos = [photo('new', 3, 60), photo('mid', 2, 60), photo('old', 1, 40)];

    const { names, report } = await run(photos, 100, new Set(['new']));

    expect(names).toEqual(['photos/mid.jpg', 'photos/old.jpg']);
    expect(report.leftOut).toEqual({ overBudget: 0, unreadable: 1 });
  });

  test('a budget of 0 leaves every photo out', async () => {
    const { names, report } = await run([photo('a', 1, 1), photo('b', 2, 1)], 0);

    expect(names).toEqual([]);
    expect(report.leftOut.overBudget).toBe(2);
  });

  test('the budget holds against the bytes actually read, not only the recorded size', async () => {
    const understated = { ...photo('liar', 2, 1) };
    const report: PhotoExportReport = { files: [], leftOut: { overBudget: 0, unreadable: 0 } };
    const read = async () => Buffer.alloc(500);
    const names: string[] = [];
    for await (const entry of photoEntries([understated], 100, report, read))
      names.push(entry.name);

    expect(names).toEqual([]);
    expect(report.leftOut.overBudget).toBe(1);
  });

  test('once the export is stopped, no further photo is read', async () => {
    const stop = new AbortController();
    const report: PhotoExportReport = { files: [], leftOut: { overBudget: 0, unreadable: 0 } };
    const read = mock(async (p: Photo) => {
      stop.abort(new Error('stopped'));
      return Buffer.alloc(p.fileSize, 1);
    });
    const names: string[] = [];
    const photos = [photo('new', 2, 1), photo('old', 1, 1)];

    const drain = async () => {
      for await (const entry of photoEntries(photos, 100, report, read, stop.signal))
        names.push(entry.name);
    };

    await expect(drain()).rejects.toThrow('stopped');
    expect(read).toHaveBeenCalledTimes(1);
    expect(names).toEqual(['photos/new.jpg']);
  });
});
