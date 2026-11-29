import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repos } from '../../app-context';
import type { Photo } from '../../db/schema';
import { NotFoundError, ValidationError } from '../../errors';
import type { BackupPhotoFile } from '../../types';
import { logger } from '../../utils/logger';
import { inspectZip, readZipEntries } from '../../utils/zip';
import { MAX_FILE_SIZE, storeRestoredPhoto } from '../photos/photo-service';
import { photoFileName } from './backup-photos';

const STAGING_PREFIX = 'vroom-restore-';
const FINISHED_JOB_TTL_MS = 60 * 60 * 1000;

export interface PhotoRestoreStatus {
  total: number;
  restored: number;
  failed: number;
  needStorage: number;
  finished: boolean;
}

const jobs = new Map<string, PhotoRestoreStatus>();

async function photosWithoutAFile(userId: string, photoIds: string[]): Promise<Photo[]> {
  const owned = (await repos().photos.findByUser(userId)).filter((p) => photoIds.includes(p.id));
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
  if (!entry || entry.file !== name || size === undefined || size > MAX_FILE_SIZE) return null;
  const data = readZipEntries(archive, new Set([name])).get(name);
  if (!data) return null;
  const bytes = Buffer.from(data);
  return createHash('sha256').update(bytes).digest('hex') === entry.sha256 ? bytes : null;
}

export async function stagePhotoRestore(
  userId: string,
  archive: Buffer,
  files: BackupPhotoFile[]
): Promise<PhotoRestoreStatus | undefined> {
  const manifest = new Map(files.map((file) => [file.photoId, file]));
  const missing = await photosWithoutAFile(userId, [...manifest.keys()]);
  if (missing.length === 0) return undefined;

  const sizes = new Map(inspectZip(archive).map((entry) => [entry.name, entry.size]));
  const dir = await mkdtemp(join(tmpdir(), STAGING_PREFIX));
  const staged: Photo[] = [];
  let failed = 0;
  try {
    for (const photo of missing) {
      const bytes = stagedBytes(archive, photo, manifest, sizes);
      if (!bytes) {
        failed++;
        continue;
      }
      await writeFile(join(dir, photo.id), bytes);
      staged.push(photo);
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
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

async function uploadStagedPhotos(
  userId: string,
  job: PhotoRestoreStatus,
  dir: string,
  photos: Photo[]
): Promise<void> {
  try {
    for (const photo of photos) {
      try {
        await storeRestoredPhoto(photo, await readFile(join(dir, photo.id)));
        job.restored++;
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) job.needStorage++;
        else job.failed++;
        logger.warn('A restored photo could not be stored', { photoId: photo.id, error });
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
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

export async function removeStalePhotoStaging(): Promise<void> {
  for (const name of await readdir(tmpdir())) {
    if (name.startsWith(STAGING_PREFIX)) {
      await rm(join(tmpdir(), name), { recursive: true, force: true });
    }
  }
}
