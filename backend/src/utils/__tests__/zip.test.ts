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

  test('an archive with data descriptors and a directory entry reads, skipping the directory', () => {
    const archive = readFileSync(
      join(import.meta.dir, 'fixtures', 'data-descriptor-with-directory.zip')
    );

    const entries = readZipEntries(archive);
    expect([...entries.keys()]).toEqual(['metadata.json', 'vehicles.csv']);
    expect(text(entries.get('vehicles.csv'))).toBe('"id"\n"v1"\n');
  });

  test('an Info-ZIP archive with ZIP64 records and size fields reads', () => {
    const archive = readFileSync(join(import.meta.dir, 'fixtures', 'zip64-info-zip.zip'));

    expect(inspectZip(archive).map((e) => [e.name, e.size])).toEqual([
      ['metadata.json', 19],
      ['vehicles.csv', 10],
    ]);
    expect(text(readZipEntries(archive).get('vehicles.csv'))).toBe('"id"\n"v1"\n');
  });

  test('a ZIP64 size field shorter than the sizes it must carry is refused as invalid', () => {
    const archive = Buffer.from(
      readFileSync(join(import.meta.dir, 'fixtures', 'zip64-info-zip.zip'))
    );
    for (let i = 0; i + 4 <= archive.length; i++) {
      if (archive.readUInt32LE(i) !== 0x02014b50) continue;
      archive.writeUInt32LE(0xffffffff, i + 20);
      archive.writeUInt32LE(0xffffffff, i + 24);
    }

    expect(() => inspectZip(archive)).toThrow(/invalid zip data/);
  });

  test('an entry that inflates past its declared size is refused', async () => {
    const archive = await zipToBuffer([{ name: 'big.csv', data: new Uint8Array(20_000_000) }]);
    const lying = withCentralField(archive, 24, 1_000);

    expect(() => readZipEntries(lying)).toThrow(/does not inflate to its declared size/);
  });

  test('an entry whose bytes no longer match its checksum is refused', async () => {
    const archive = Buffer.from(
      await zipToBuffer([{ name: 'a.csv', data: Buffer.from('id,amount\n1,100\n'), store: true }])
    );
    const dataStart = 30 + archive.readUInt16LE(26) + archive.readUInt16LE(28);
    archive[dataStart + 12] = (archive[dataStart + 12] ?? 0) ^ 0x01;

    expect(() => readZipEntries(archive)).toThrow(/checksum/);
  });

  test('an archive that names one entry twice is refused, so a size check cannot read the wrong copy', async () => {
    const archive = await zipToBuffer([
      { name: 'photos/p1.jpg', data: new Uint8Array(5_000) },
      { name: 'photos/p1.jpg', data: Buffer.from([1, 2, 3]), store: true },
    ]);

    expect(() => inspectZip(archive)).toThrow(/appears more than once/);
    expect(() => readZipEntries(archive, new Set(['photos/p1.jpg']))).toThrow(
      /appears more than once/
    );
  });

  test('bytes that are not a ZIP archive are refused', () => {
    expect(() => inspectZip(Buffer.from('not a zip at all'))).toThrow();
  });
});

function withCentralField(archive: Uint8Array, field: number, value: number): Buffer {
  const patched = Buffer.from(archive);
  for (let i = 0; i + 4 <= patched.length; i++) {
    if (patched.readUInt32LE(i) === 0x02014b50) patched.writeUInt32LE(value, i + field);
  }
  return patched;
}
