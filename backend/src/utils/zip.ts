import { unzipSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate';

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

export function inspectZip(archive: Uint8Array): ZipEntryInfo[] {
  const entries: ZipEntryInfo[] = [];
  unzipSync(archive, {
    filter: (file) => {
      entries.push({ name: file.name, compressedSize: file.size, size: file.originalSize });
      return false;
    },
  });
  return entries;
}

export function readZipEntries(
  archive: Uint8Array,
  names?: ReadonlySet<string>
): Map<string, Uint8Array> {
  const files = unzipSync(archive, { filter: (file) => !names || names.has(file.name) });
  return new Map(Object.entries(files));
}

export async function writeZip(
  entries: AsyncIterable<ZipInput> | Iterable<ZipInput>,
  sink: (chunk: Uint8Array) => void | Promise<void>
): Promise<void> {
  const pending: Uint8Array[] = [];
  let failure: Error | null = null;
  let finished = false;
  const zip = new Zip((err, chunk, final) => {
    if (err) failure = err;
    else pending.push(chunk);
    if (final) finished = true;
  });
  const flush = async () => {
    if (failure) throw failure;
    for (let chunk = pending.shift(); chunk; chunk = pending.shift()) await sink(chunk);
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

export async function zipToBuffer(entries: Iterable<ZipInput>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  await writeZip(entries, (chunk) => {
    chunks.push(chunk);
  });
  return Buffer.concat(chunks);
}
