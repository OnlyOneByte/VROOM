import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { repos } from '../../app-context';
import type { Photo } from '../../db/schema';
import { NotFoundError, ValidationError } from '../../errors';
import type { BackupPhotoFile } from '../../types';
import { logger } from '../../utils/logger';
import { inspectZip, readZipEntries } from '../../utils/zip';
import { ALLOWED_MIME_TYPES, MAX_FILE_SIZE, storeRestoredPhoto } from '../photos/photo-service';
import { photoFileName } from './backup-photos';

const STAGING_PREFIX = 'vroom-restore-';
export const EXPORT_FOLDER_PREFIX = 'vroom-backup-';
const FINISHED_JOB_TTL_MS = 60 * 60 * 1000;

const photoFilesSchema = z.array(
  z.object({
    photoId: z.string().min(1),
    file: z.string().min(1),
    size: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    mimeType: z.string(),
  })
);

export interface PhotoRestoreStatus {
  total: number;
  restored: number;
  failed: number;
  needStorage: number;
  finished: boolean;
}

const jobs = new Map<string, PhotoRestoreStatus>();

async function photosWithoutAFile(userId: string, photoIds: Set<string>): Promise<Photo[]> {
  const owned = (await repos().photos.findByUser(userId)).filter((p) => photoIds.has(p.id));
  const withRefs = new Set(
    (await repos().photoRefs.findAllByPhotos(owned.map((p) => p.id))).map((ref) => ref.photoId)
  );
  return owned.filter((p) => !withRefs.has(p.id));
}

function stagedBytes(
  archive: Buffer,
  photo: Photo,
  manifest: Map<string, BackupPhotoFile>,
  sizes: Map<string, number>
): Buffer | null {
  const entry = manifest.get(photo.id);
  const name = photoFileName(photo);
  const size = sizes.get(name);
  if (!ALLOWED_MIME_TYPES.includes(photo.mimeType)) return null;
  if (!entry || entry.file !== name || size === undefined || size > MAX_FILE_SIZE) return null;
  const data = readZipEntries(archive, new Set([name])).get(name);
  if (!data) return null;
  const bytes = Buffer.from(data);
  return createHash('sha256').update(bytes).digest('hex') === entry.sha256 ? bytes : null;
}

export async function stagePhotoRestore(
  userId: string,
  archive: Buffer,
  files: unknown
): Promise<PhotoRestoreStatus | undefined> {
  const running = jobs.get(userId);
  if (running && !running.finished) return { ...running };
  const parsed = photoFilesSchema.safeParse(files);
  if (!parsed.success) {
    logger.warn('Backup photo list is malformed; no photo files were restored');
    return undefined;
  }
  const manifest = new Map(parsed.data.map((file) => [file.photoId, file]));
  const missing = await photosWithoutAFile(userId, new Set(manifest.keys()));
  if (missing.length === 0) return undefined;

  const sizes = new Map(inspectZip(archive).map((entry) => [entry.name, entry.size]));
  const dir = await mkdtemp(join(tmpdir(), STAGING_PREFIX));
  const staged: Photo[] = [];
  let failed = 0;
  for (const photo of missing) {
    try {
      const bytes = stagedBytes(archive, photo, manifest, sizes);
      if (!bytes) throw new Error('the photo file is missing, too large or altered');
      await writeFile(join(dir, photo.id), bytes);
      staged.push(photo);
    } catch (error) {
      logger.warn('A photo file in the backup could not be staged', { photoId: photo.id, error });
      failed++;
    }
  }

  const job: PhotoRestoreStatus = {
    total: missing.length,
    restored: 0,
    failed,
    needStorage: 0,
    finished: false,
  };
  jobs.set(userId, job);
  void uploadStagedPhotos(userId, job, dir, staged);
  return { ...job };
}

async function stillWithoutAFile(photo: Photo): Promise<boolean> {
  return (await repos().photoRefs.findAllByPhotos([photo.id])).length === 0;
}

async function uploadStagedPhotos(
  userId: string,
  job: PhotoRestoreStatus,
  dir: string,
  photos: Photo[]
): Promise<void> {
  try {
    for (const photo of photos) {
      try {
        if (await stillWithoutAFile(photo)) {
          await storeRestoredPhoto(photo, await readFile(join(dir, photo.id)));
          job.restored++;
        } else {
          job.total--;
        }
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) job.needStorage++;
        else job.failed++;
        logger.warn('A restored photo could not be stored', { photoId: photo.id, error });
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((error: unknown) =>
      logger.warn('Photo restore files could not be removed', { dir, error })
    );
    job.finished = true;
    setTimeout(() => {
      if (jobs.get(userId) === job) jobs.delete(userId);
    }, FINISHED_JOB_TTL_MS).unref();
  }
}

export function latestPhotoRestore(userId: string): PhotoRestoreStatus | null {
  const job = jobs.get(userId);
  return job ? { ...job } : null;
}

const STALE_TEMP_FOLDER = new RegExp(`^(${STAGING_PREFIX}|${EXPORT_FOLDER_PREFIX})[A-Za-z0-9]{6}$`);

export async function removeStaleBackupTemp(): Promise<void> {
  for (const entry of await readdir(tmpdir(), { withFileTypes: true })) {
    if (entry.isDirectory() && STALE_TEMP_FOLDER.test(entry.name)) {
      await rm(join(tmpdir(), entry.name), { recursive: true, force: true });
    }
  }
}
