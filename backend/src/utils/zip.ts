import { crc32, inflateRawSync } from 'node:zlib';
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';

export interface ZipEntryInfo {
  name: string;
  compressedSize: number;
  size: number;
}

export interface ZipInput {
  name: string;
  data: Uint8Array;
  store?: boolean;
}

interface CentralEntry extends ZipEntryInfo {
  method: number;
  crc: number;
  localOffset: number;
}

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_END_LOCATOR = 0x07064b50;
const ZIP64_END = 0x06064b50;
const CENTRAL_HEADER = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const ZIP64_EXTRA = 0x0001;
const MAX_U32 = 0xffffffff;
const MAX_U16 = 0xffff;
const STORED = 0;
const DEFLATED = 8;

function invalid(reason: string): never {
  throw new Error(`invalid zip data: ${reason}`);
}

function findEndOfCentralDirectory(zip: Buffer): number {
  const earliest = Math.max(0, zip.length - 22 - MAX_U16);
  for (let i = zip.length - 22; i >= earliest; i--) {
    if (zip.readUInt32LE(i) === END_OF_CENTRAL_DIRECTORY) return i;
  }
  return invalid('no end of central directory');
}

function centralDirectory(zip: Buffer): { offset: number; count: number } {
  const end = findEndOfCentralDirectory(zip);
  let count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const locator = end - 20;
  if (locator >= 0 && zip.readUInt32LE(locator) === ZIP64_END_LOCATOR) {
    const zip64End = Number(zip.readBigUInt64LE(locator + 8));
    if (zip64End + 56 > locator || zip.readUInt32LE(zip64End) !== ZIP64_END) {
      invalid('bad zip64 end record');
    }
    count = Number(zip.readBigUInt64LE(zip64End + 32));
    offset = Number(zip.readBigUInt64LE(zip64End + 48));
  }
  return { offset, count };
}

function zip64Values(
  zip: Buffer,
  extraStart: number,
  extraEnd: number,
  needed: { size: boolean; compressed: boolean; offset: boolean }
): { size?: number; compressed?: number; offset?: number } {
  for (let at = extraStart; at + 4 <= extraEnd; ) {
    const id = zip.readUInt16LE(at);
    const length = zip.readUInt16LE(at + 2);
    if (id === ZIP64_EXTRA) {
      const fieldEnd = Math.min(at + 4 + length, extraEnd);
      let field = at + 4;
      const next = () => {
        if (field + 8 > fieldEnd) invalid('zip64 extra field is too short');
        const value = Number(zip.readBigUInt64LE(field));
        field += 8;
        return value;
      };
      return {
        size: needed.size ? next() : undefined,
        compressed: needed.compressed ? next() : undefined,
        offset: needed.offset ? next() : undefined,
      };
    }
    at += 4 + length;
  }
  if (needed.size || needed.compressed || needed.offset) invalid('zip64 extra field is missing');
  return {};
}

function readCentralEntries(archive: Uint8Array): CentralEntry[] {
  const zip = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  if (zip.length < 22) invalid('too short');
  const { offset, count } = centralDirectory(zip);
  const entries: CentralEntry[] = [];
  const names = new Set<string>();
  let at = offset;
  for (let i = 0; i < count; i++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== CENTRAL_HEADER)
      invalid('bad central header');
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    let compressedSize = zip.readUInt32LE(at + 20);
    let size = zip.readUInt32LE(at + 24);
    let localOffset = zip.readUInt32LE(at + 42);
    const extraStart = at + 46 + nameLength;
    if (extraStart + extraLength + commentLength > zip.length) invalid('central header overruns');
    const wide = zip64Values(zip, extraStart, extraStart + extraLength, {
      size: size === MAX_U32,
      compressed: compressedSize === MAX_U32,
      offset: localOffset === MAX_U32,
    });
    size = wide.size ?? size;
    compressedSize = wide.compressed ?? compressedSize;
    localOffset = wide.offset ?? localOffset;
    const name = zip.toString('utf-8', at + 46, at + 46 + nameLength);
    if (names.has(name)) invalid(`${name} appears more than once`);
    names.add(name);
    entries.push({
      name,
      method: zip.readUInt16LE(at + 10),
      crc: zip.readUInt32LE(at + 16),
      compressedSize,
      size,
      localOffset,
    });
    at = extraStart + extraLength + commentLength;
  }
  return entries;
}

function inflateEntry(zip: Uint8Array, entry: CentralEntry): Uint8Array {
  const view = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const local = entry.localOffset;
  if (local + 30 > view.length || view.readUInt32LE(local) !== LOCAL_HEADER) {
    invalid(`bad local header for ${entry.name}`);
  }
  const start = local + 30 + view.readUInt16LE(local + 26) + view.readUInt16LE(local + 28);
  const raw = view.subarray(start, start + entry.compressedSize);
  if (raw.length !== entry.compressedSize) invalid(`${entry.name} is truncated`);
  let data: Buffer;
  if (entry.method === STORED) data = raw;
  else if (entry.method === DEFLATED) {
    try {
      data = inflateRawSync(raw, { maxOutputLength: Math.max(entry.size, 1) });
    } catch {
      return invalid(`${entry.name} does not inflate to its declared size`);
    }
  } else return invalid(`${entry.name} uses an unsupported compression method`);
  if (data.length !== entry.size) invalid(`${entry.name} does not match its declared size`);
  if (crc32(data) >>> 0 !== entry.crc) invalid(`${entry.name} fails its checksum`);
  return data;
}

export function inspectZip(archive: Uint8Array): ZipEntryInfo[] {
  return readCentralEntries(archive).map(({ name, compressedSize, size }) => ({
    name,
    compressedSize,
    size,
  }));
}

export function readZipEntries(
  archive: Uint8Array,
  names?: ReadonlySet<string>
): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const entry of readCentralEntries(archive)) {
    if (entry.name.endsWith('/') || (names && !names.has(entry.name))) continue;
    files.set(entry.name, inflateEntry(archive, entry));
  }
  return files;
}

export async function writeZip(
  entries: AsyncIterable<ZipInput> | Iterable<ZipInput>,
  sink: (chunk: Uint8Array) => void | Promise<void>
): Promise<void> {
  const pending: Uint8Array[] = [];
  let written = 0;
  let failure: Error | null = null;
  let finished = false;
  const zip = new Zip((err, chunk, final) => {
    if (err) failure = err;
    else pending.push(chunk);
    if (final) finished = true;
  });
  const flush = async () => {
    if (failure) throw failure;
    for (let chunk = pending.shift(); chunk; chunk = pending.shift()) {
      written += chunk.length;
      if (written > MAX_U32)
        throw new Error('ZIP archive would pass 4 GiB, which this writer cannot record');
      await sink(chunk);
    }
  };

  for await (const entry of entries) {
    const file = entry.store ? new ZipPassThrough(entry.name) : new ZipDeflate(entry.name);
    zip.add(file);
    file.push(entry.data, true);
    await flush();
  }
  zip.end();
  await flush();
  if (!finished) throw new Error('ZIP writer did not finish');
}

export async function zipToBuffer(
  entries: AsyncIterable<ZipInput> | Iterable<ZipInput>
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  await writeZip(entries, (chunk) => {
    chunks.push(chunk);
  });
  return Buffer.concat(chunks);
}
