import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectZip, readZipEntries, zipToBuffer } from '../zip';

const CASES = 2_000;

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function corrupt(original: Buffer, random: () => number): Buffer {
  const pick = (n: number) => Math.floor(random() * n);
  const bytes = Buffer.from(original);
  switch (pick(4)) {
    case 0:
      return bytes.subarray(0, pick(bytes.length));
    case 1: {
      for (let flips = 1 + pick(4); flips > 0; flips--) bytes[pick(bytes.length)] ^= 1 + pick(255);
      return bytes;
    }
    case 2: {
      const at = pick(bytes.length - 4);
      bytes.writeUInt32LE(
        [0, 0xffffffff, pick(2 ** 32), bytes.length + pick(1000)][pick(4)] ?? 0,
        at
      );
      return bytes;
    }
    default: {
      const start = pick(bytes.length);
      return Buffer.concat([bytes.subarray(0, start), bytes.subarray(start + 1 + pick(64))]);
    }
  }
}

function fuzz(archive: Buffer, originals: Iterable<Uint8Array>, seed: number) {
  const knownBytes = new Set([...originals].map((data) => Buffer.from(data).toString('hex')));
  const random = seeded(seed);
  const outcomes = { refused: 0, read: 0, reasons: new Set<string>() };

  for (let i = 0; i < CASES; i++) {
    const damaged = corrupt(archive, random);
    let files: Map<string, Uint8Array>;
    try {
      inspectZip(damaged);
      files = readZipEntries(damaged);
    } catch (error) {
      expect(error, `case ${i} fails with an Error`).toBeInstanceOf(Error);
      expect((error as Error).message, `case ${i} is refused as invalid data`).toStartWith(
        'invalid zip data'
      );
      outcomes.reasons.add((error as Error).message.replace(/: .* (does|is|uses|fails)/, ': $1'));
      outcomes.refused++;
      continue;
    }
    for (const [name, data] of files) {
      expect(
        knownBytes.has(Buffer.from(data).toString('hex')),
        `case ${i}: ${name} came back with bytes no original entry has`
      ).toBe(true);
    }
    outcomes.read++;
  }
  return outcomes;
}

describe('the ZIP reader on damaged archives', () => {
  test(`${CASES} random truncations, byte flips and field rewrites never yield altered data`, async () => {
    const originals = new Map<string, Buffer>([
      ['metadata.json', Buffer.from('{"version":"3.2.0","timestamp":"2026-01-01T00:00:00Z"}')],
      ['vehicles.csv', Buffer.from(`"id","make"\n${'"v1","Honda"\n'.repeat(40)}`)],
      ['photos/p1.jpg', Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37) % 256))],
    ]);
    const archive = await zipToBuffer(
      [...originals].map(([name, data]) => ({ name, data, store: name.startsWith('photos/') }))
    );

    const outcomes = fuzz(archive, originals.values(), 0x5eed967);

    expect(outcomes.refused).toBeGreaterThan(CASES / 2);
    expect(outcomes.read).toBeGreaterThan(0);
  });

  test(`${CASES} damaged copies of a ZIP64 archive reach the ZIP64 checks and never yield altered data`, () => {
    const archive = readFileSync(join(import.meta.dir, 'fixtures', 'zip64-info-zip.zip'));

    const outcomes = fuzz(archive, readZipEntries(archive).values(), 0x64);

    expect(outcomes.refused).toBeGreaterThan(CASES / 2);
    expect([...outcomes.reasons].some((reason) => reason.includes('zip64'))).toBe(true);
  });
});
