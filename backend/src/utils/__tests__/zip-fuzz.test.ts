import { describe, expect, test } from 'bun:test';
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
    const knownBytes = new Set([...originals.values()].map((data) => data.toString('hex')));
    const random = seeded(0x5eed967);
    const outcomes = { refused: 0, read: 0 };

    for (let i = 0; i < CASES; i++) {
      const damaged = corrupt(archive, random);
      let files: Map<string, Uint8Array>;
      try {
        inspectZip(damaged);
        files = readZipEntries(damaged);
      } catch (error) {
        expect(error, `case ${i} fails with an Error`).toBeInstanceOf(Error);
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

    expect(outcomes.refused).toBeGreaterThan(CASES / 2);
    expect(outcomes.read).toBeGreaterThan(0);
  });
});
