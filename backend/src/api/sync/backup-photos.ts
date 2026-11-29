import { createHash } from 'node:crypto';
import type { Photo } from '../../db/schema';
import type { BackupPhotoFile } from '../../types';
import { logger } from '../../utils/logger';
import type { ZipInput } from '../../utils/zip';
import { readPhotoBytes } from '../photos/photo-service';

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

export interface PhotoExportReport {
  files: BackupPhotoFile[];
  leftOut: { overBudget: number; unreadable: number };
}

export function photoFileName(photo: Pick<Photo, 'id' | 'mimeType'>): string {
  return `photos/${photo.id}.${EXTENSIONS[photo.mimeType] ?? 'bin'}`;
}

export async function* photoEntries(
  photos: Photo[],
  budgetBytes: number,
  report: PhotoExportReport,
  read: (photo: Photo) => Promise<Buffer> = readPhotoBytes,
  signal?: AbortSignal
): AsyncGenerator<ZipInput> {
  const newestFirst = [...photos].sort(
    (a, b) =>
      (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0) || a.id.localeCompare(b.id)
  );
  let used = 0;
  for (const [index, photo] of newestFirst.entries()) {
    if (used + photo.fileSize > budgetBytes) {
      report.leftOut.overBudget += newestFirst.length - index;
      return;
    }
    signal?.throwIfAborted();
    let data: Buffer;
    try {
      data = await read(photo);
    } catch (error) {
      logger.warn('Photo left out of the backup: its file could not be read', {
        photoId: photo.id,
        error,
      });
      report.leftOut.unreadable++;
      continue;
    }
    if (used + data.length > budgetBytes) {
      report.leftOut.overBudget += newestFirst.length - index;
      return;
    }
    used += data.length;
    const file = photoFileName(photo);
    report.files.push({
      photoId: photo.id,
      file,
      size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      mimeType: photo.mimeType,
    });
    yield { name: file, data, store: true };
  }
}
