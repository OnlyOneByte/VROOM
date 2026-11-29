import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectZip, readZipEntries, writeZip, type ZipInput, zipToBuffer } from '../zip';

const text = (data: Uint8Array | undefined) => Buffer.from(data ?? []).toString('utf-8');

describe('zip', () => {
  test('a written archive reads back entry for entry', async () => {
    const archive = await zipToBuffer([
      { name: 'metadata.json', data: Buffer.from('{"version":"3.1.0"}') },
      { name: 'photos/p1.jpg', data: Buffer.from([0xff, 0xd8, 0xff, 0x00]), store: true },
    ]);

    const entries = readZipEntries(archive);
    expect([...entries.keys()]).toEqual(['metadata.json', 'photos/p1.jpg']);
    expect(text(entries.get('metadata.json'))).toBe('{"version":"3.1.0"}');
    expect([...(entries.get('photos/p1.jpg') ?? [])]).toEqual([0xff, 0xd8, 0xff, 0x00]);
  });

  test('inspect reports declared sizes, and a stored entry is not compressed', async () => {
    const repetitive = Buffer.from('a'.repeat(10_000));
    const archive = await zipToBuffer([
      { name: 'deflated.txt', data: repetitive },
      { name: 'stored.bin', data: repetitive, store: true },
    ]);

    const [deflated, stored] = inspectZip(archive);
    expect(deflated).toMatchObject({ name: 'deflated.txt', size: 10_000 });
    expect(deflated?.compressedSize).toBeLessThan(1_000);
    expect(stored).toEqual({ name: 'stored.bin', size: 10_000, compressedSize: 10_000 });
  });

  test('only the named entries are inflated', async () => {
    const archive = await zipToBuffer([
      { name: 'keep.csv', data: Buffer.from('id\n') },
      { name: 'skip.csv', data: Buffer.from('id\n') },
    ]);

    expect([...readZipEntries(archive, new Set(['keep.csv'])).keys()]).toEqual(['keep.csv']);
  });

  test('the writer hands the archive to the sink in pieces, as entries arrive', async () => {
    async function* entries(): AsyncIterable<ZipInput> {
      for (let i = 0; i < 3; i++) yield { name: `e${i}.txt`, data: Buffer.from(`entry ${i}`) };
    }
    const chunks: Uint8Array[] = [];
    await writeZip(entries(), async (chunk) => {
      chunks.push(chunk);
    });

    expect(chunks.length).toBeGreaterThan(3);
    const entriesRead = readZipEntries(Buffer.concat(chunks));
    expect(text(entriesRead.get('e2.txt'))).toBe('entry 2');
  });

  test('an archive written by the previous ZIP library still reads, sizes included', () => {
    const archive = readFileSync(join(import.meta.dir, 'fixtures', 'adm-zip-written.zip'));

    const sizes = Object.fromEntries(inspectZip(archive).map((e) => [e.name, e.size]));
    expect(sizes).toEqual({ 'metadata.json': 19, 'vehicles.csv': 25, 'big.txt': 5000 });
    const entries = readZipEntries(archive);
    expect(JSON.parse(text(entries.get('metadata.json')))).toEqual({ version: '3.1.0' });
    expect(text(entries.get('big.txt'))).toBe('x'.repeat(5000));
  });

  test('bytes that are not a ZIP archive are refused', () => {
    expect(() => inspectZip(Buffer.from('not a zip at all'))).toThrow();
  });
});
