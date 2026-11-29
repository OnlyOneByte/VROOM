import { readFileSync, writeFileSync } from 'node:fs';
import { zipSync } from 'fflate';
import { inspectZip, readZipEntries } from '../utils/zip';

export interface ZipArchiveEntry {
  entryName: string;
  header: { size: number; compressedSize: number };
  getData(): Buffer;
}

export class ZipArchive {
  private readonly files = new Map<string, Uint8Array>();
  private readonly sizes = new Map<string, { size: number; compressedSize: number }>();

  constructor(source?: Uint8Array | string) {
    if (!source) return;
    const archive = typeof source === 'string' ? readFileSync(source) : source;
    for (const info of inspectZip(archive)) {
      this.sizes.set(info.name, { size: info.size, compressedSize: info.compressedSize });
    }
    for (const [name, data] of readZipEntries(archive)) this.files.set(name, data);
  }

  addFile(name: string, data: Uint8Array): void {
    this.files.set(name, data);
    this.sizes.delete(name);
  }

  updateFile(entry: string | ZipArchiveEntry, data: Uint8Array): void {
    this.addFile(typeof entry === 'string' ? entry : entry.entryName, data);
  }

  deleteFile(name: string): void {
    this.files.delete(name);
    this.sizes.delete(name);
  }

  readAsText(name: string): string {
    const data = this.files.get(name);
    if (!data) throw new Error(`No entry named ${name}`);
    return Buffer.from(data).toString('utf-8');
  }

  getEntry(name: string): ZipArchiveEntry | null {
    const data = this.files.get(name);
    if (!data) return null;
    const header = this.sizes.get(name) ?? { size: data.length, compressedSize: data.length };
    return { entryName: name, header, getData: () => Buffer.from(data) };
  }

  getEntries(): ZipArchiveEntry[] {
    return [...this.files.keys()].map((name) => this.getEntry(name) as ZipArchiveEntry);
  }

  toBuffer(): Buffer {
    return Buffer.from(zipSync(Object.fromEntries(this.files)));
  }

  writeZip(path: string): void {
    writeFileSync(path, this.toBuffer());
  }
}
