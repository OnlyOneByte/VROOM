import { randomUUID } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG } from '../../config';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../errors';
import { logger } from '../../utils/logger';
import { RESTORE_PART_MAX_BYTES, restoreTooLargeMessage } from './restore-body-limit';
import { UPLOAD_PREFIX } from './temp-folders';

const MB = 1024 * 1024;

export const UPLOAD_IDLE_EXPIRY_MS = 30 * 60 * 1000;
export const UPLOAD_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const UPLOAD_FIRST_PART_WAIT_MS = 2 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;
const OPEN_UPLOADS_PER_USER = 2;
const OPEN_UPLOADS_ON_SERVER = CONFIG.rateLimit.heavyJobsAtOnce * 2;
const BUSY_RETRY_AFTER_SECONDS = 30;

interface UploadSession {
  id: string;
  userId: string;
  dir: string;
  path: string;
  totalBytes: number;
  receivedBytes: number;
  nextPart: number;
  busy: boolean;
  deleteWhenIdle: boolean;
  touchedAt: number;
  startedAt: number;
}

export interface UploadProgress {
  uploadId: string;
  totalBytes: number;
  receivedBytes: number;
  nextPart: number;
  partMaxBytes: number;
  expiresInSeconds: number;
}

export class BackupTooLargeError extends AppError {
  constructor(message: string) {
    super(message, 413, true);
  }

  override get code(): string {
    return 'BACKUP_TOO_LARGE';
  }
}

class UploadsBusyError extends AppError {
  constructor() {
    super(
      'The server is holding as many restore uploads as it can. Try again in a moment.',
      503,
      true,
      {
        retryAfter: BUSY_RETRY_AFTER_SECONDS,
      }
    );
  }

  override get code(): string {
    return 'SERVER_BUSY';
  }
}

const sessions = new Map<string, UploadSession>();
let sweeper: ReturnType<typeof setInterval> | undefined;

function progressOf(session: UploadSession): UploadProgress {
  const idleWindow =
    session.receivedBytes === 0 ? UPLOAD_FIRST_PART_WAIT_MS : UPLOAD_IDLE_EXPIRY_MS;
  return {
    uploadId: session.id,
    totalBytes: session.totalBytes,
    receivedBytes: session.receivedBytes,
    nextPart: session.nextPart,
    partMaxBytes: RESTORE_PART_MAX_BYTES,
    expiresInSeconds: Math.floor(
      Math.max(0, Math.min(idleWindow, session.startedAt + UPLOAD_MAX_AGE_MS - Date.now())) / 1000
    ),
  };
}

function forgetSession(session: UploadSession): void {
  if (sessions.get(session.id) === session) sessions.delete(session.id);
  if (sessions.size === 0 && sweeper) {
    clearInterval(sweeper);
    sweeper = undefined;
  }
}

async function deleteFiles(session: UploadSession): Promise<void> {
  await rm(session.dir, { recursive: true, force: true }).catch((error: unknown) =>
    logger.warn('A restore upload folder could not be removed', { error })
  );
}

async function removeSession(session: UploadSession): Promise<void> {
  forgetSession(session);
  await deleteFiles(session);
}

export async function expireIdleUploads(now = Date.now()): Promise<void> {
  for (const session of [...sessions.values()]) {
    const idle = now - session.touchedAt > UPLOAD_IDLE_EXPIRY_MS;
    const tooOld = now - session.startedAt > UPLOAD_MAX_AGE_MS;
    const neverSent =
      session.receivedBytes === 0 && now - session.touchedAt > UPLOAD_FIRST_PART_WAIT_MS;
    if (!session.busy && (idle || tooOld || neverSent)) {
      await removeSession(session);
    }
  }
}

function startSweeper(): void {
  sweeper ??= setInterval(() => {
    void expireIdleUploads();
  }, SWEEP_EVERY_MS);
  sweeper.unref?.();
}

function ownedSession(userId: string, uploadId: string): UploadSession {
  const session = sessions.get(uploadId);
  if (!session || session.userId !== userId) throw new NotFoundError('Restore upload');
  return session;
}

export async function startRestoreUpload(
  userId: string,
  totalBytes: number
): Promise<UploadProgress> {
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    throw new ValidationError('size must be the backup size in bytes');
  }
  if (totalBytes > CONFIG.backup.maxUploadSize) {
    throw new BackupTooLargeError(restoreTooLargeMessage(totalBytes));
  }
  await expireIdleUploads();
  const evicted = reserveUploadSlot(userId);
  try {
    await Promise.all(evicted.map(deleteFiles));
    return progressOf(await openSession(userId, randomUUID(), totalBytes));
  } finally {
    releaseUploadSlot(userId);
  }
}

const openingByUser = new Map<string, number>();
let openingOnServer = 0;

function reserveUploadSlot(userId: string): UploadSession[] {
  const own = [...sessions.values()]
    .filter((session) => session.userId === userId)
    .sort((a, b) => a.touchedAt - b.touchedAt);
  const opening = openingByUser.get(userId) ?? 0;
  const evicted: UploadSession[] = [];
  while (own.length + opening >= OPEN_UPLOADS_PER_USER) {
    const oldest = own.shift();
    if (!oldest || oldest.busy) {
      throw new ConflictError('Your other restore uploads are still running');
    }
    evicted.push(oldest);
  }
  if (sessions.size - evicted.length + openingOnServer >= OPEN_UPLOADS_ON_SERVER) {
    throw new UploadsBusyError();
  }
  for (const session of evicted) forgetSession(session);
  openingByUser.set(userId, opening + 1);
  openingOnServer++;
  return evicted;
}

function releaseUploadSlot(userId: string): void {
  const left = (openingByUser.get(userId) ?? 1) - 1;
  if (left > 0) openingByUser.set(userId, left);
  else openingByUser.delete(userId);
  openingOnServer--;
}

async function openSession(userId: string, id: string, totalBytes: number): Promise<UploadSession> {
  const dir = await mkdtemp(join(tmpdir(), UPLOAD_PREFIX));
  const session: UploadSession = {
    id,
    userId,
    dir,
    path: join(dir, 'backup.zip'),
    totalBytes,
    receivedBytes: 0,
    nextPart: 0,
    busy: false,
    deleteWhenIdle: false,
    touchedAt: Date.now(),
    startedAt: Date.now(),
  };
  await (await open(session.path, 'w')).close();
  sessions.set(session.id, session);
  startSweeper();
  return session;
}

export async function openCompletedRestoreUploadForTests(
  userId: string,
  uploadId: string,
  archive: Uint8Array
): Promise<void> {
  const existing = sessions.get(uploadId);
  if (existing) await removeSession(existing);
  const session = await openSession(userId, uploadId, archive.byteLength);
  await Bun.write(session.path, archive);
  session.receivedBytes = archive.byteLength;
  session.nextPart = 1;
}

async function writeBody(
  session: UploadSession,
  body: ReadableStream<Uint8Array>
): Promise<number> {
  const room = Math.min(RESTORE_PART_MAX_BYTES, session.totalBytes - session.receivedBytes);
  const handle = await open(session.path, 'r+');
  let written = 0;
  try {
    for await (const chunk of body) {
      if (written + chunk.byteLength > room) {
        throw new BackupTooLargeError(
          written + chunk.byteLength > RESTORE_PART_MAX_BYTES
            ? `A part can be at most ${RESTORE_PART_MAX_BYTES / MB} MB`
            : 'This part goes past the backup size given when the upload started'
        );
      }
      await handle.write(chunk, 0, chunk.byteLength, session.receivedBytes + written);
      written += chunk.byteLength;
    }
    return written;
  } catch (error) {
    await handle.truncate(session.receivedBytes);
    throw error;
  } finally {
    await handle.close();
  }
}

export async function addRestoreUploadPart(
  userId: string,
  uploadId: string,
  part: number,
  body: ReadableStream<Uint8Array> | null
): Promise<UploadProgress> {
  const session = ownedSession(userId, uploadId);
  if (session.busy) throw new ConflictError('This upload is in use; wait for it to finish');
  if (session.receivedBytes === session.totalBytes) {
    throw new ConflictError('Every part of this upload has already arrived');
  }
  if (part !== session.nextPart) {
    throw new AppError(
      `Part ${part} is out of order; part ${session.nextPart} is next`,
      409,
      true,
      { nextPart: session.nextPart }
    );
  }
  if (!body) throw new ValidationError('The part has no data');
  session.busy = true;
  try {
    const written = await writeBody(session, body);
    if (written === 0) throw new ValidationError('The part has no data');
    session.receivedBytes += written;
    session.nextPart++;
    return progressOf(session);
  } finally {
    await finishUse(session);
  }
}

export async function withCompletedRestoreUpload<T>(
  userId: string,
  uploadId: string,
  use: (archive: Buffer) => Promise<T>
): Promise<{ result: T; done: () => Promise<void> }> {
  const session = ownedSession(userId, uploadId);
  if (session.busy) throw new ConflictError('This upload is still being used');
  if (session.receivedBytes !== session.totalBytes) {
    throw new AppError(
      `The upload is incomplete: ${session.receivedBytes} of ${session.totalBytes} bytes received`,
      409,
      true,
      { nextPart: session.nextPart }
    );
  }
  session.busy = true;
  try {
    const mapped = Bun.mmap(session.path, { shared: false });
    const archiveReadFromDisk = Buffer.from(mapped.buffer, mapped.byteOffset, mapped.byteLength);
    const result = await use(archiveReadFromDisk);
    return { result, done: () => removeSession(session) };
  } finally {
    await finishUse(session);
  }
}

export async function cancelRestoreUpload(userId: string, uploadId: string): Promise<void> {
  const session = ownedSession(userId, uploadId);
  if (session.busy) {
    forgetSession(session);
    session.deleteWhenIdle = true;
    return;
  }
  await removeSession(session);
}

async function finishUse(session: UploadSession): Promise<void> {
  session.busy = false;
  session.touchedAt = Date.now();
  if (session.deleteWhenIdle) await deleteFiles(session);
}

export async function dropAllRestoreUploadsForTests(): Promise<void> {
  for (const session of [...sessions.values()]) await removeSession(session);
}
