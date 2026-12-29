import { and, asc, eq, gt, ne, or, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { lockAll } from '../../db/row-locks';
import {
  expenses,
  insuranceClaims,
  insurancePolicies,
  odometerEntries,
  photoRefs,
  photos,
  userProviders,
  users,
  vehicles,
} from '../../db/schema';
import { isSyncError } from '../../errors';
import { logger } from '../../utils/logger';
import { OPERATION_TIMEOUTS, withTimeout } from '../../utils/timeout';
import { copyTarget } from '../photos/hand-overs';
import { MAX_FILE_SIZE } from '../photos/photo-service';
import {
  getStorageProviderRegistry,
  STORAGE_PROVIDERS,
} from '../providers/domains/storage/registry';
import {
  ENTITY_TO_CATEGORY,
  type PhotoCategory,
  type StorageProvider,
  type StorageRef,
} from '../providers/domains/storage/storage-provider';
import { DEMO_USER_ID } from './demo-account';

export const PHOTO_COPY_BATCH = 200;
const PENDING_ACCOUNTS_PAGE = 25;

const ownerOfCar = (car: SQL) =>
  sql`(select ${vehicles.userId} from ${vehicles} where ${vehicles.id} = ${car})`;

const carOf = (table: typeof expenses | typeof odometerEntries) =>
  sql`(select ${table.vehicleId} from ${table} where ${table.id} = ${photos.entityId})`;

export function photoEntityOwner(): SQL {
  const policyOwner = sql`(select ${insurancePolicies.userId} from ${insurancePolicies} where ${insurancePolicies.id} = ${photos.entityId})`;
  const claimOwner = sql`(select ${insurancePolicies.userId} from ${insuranceClaims} inner join ${insurancePolicies} on ${eq(insurancePolicies.id, insuranceClaims.policyId)} where ${insuranceClaims.id} = ${photos.entityId})`;
  const byEntity = sql`case ${photos.entityType}
    when 'vehicle' then ${ownerOfCar(sql`${photos.entityId}`)}
    when 'expense' then ${ownerOfCar(carOf(expenses))}
    when 'odometer_entry' then ${ownerOfCar(carOf(odometerEntries))}
    when 'insurance_policy' then ${policyOwner}
    when 'insurance_claim' then ${claimOwner}
  end`;
  return sql`coalesce(${byEntity}, ${photos.userId})`;
}

const PHOTO_ONLY_TYPES = Object.entries(STORAGE_PROVIDERS)
  .filter(([, descriptor]) => descriptor.features.photoOnly)
  .map(([type]) => type);

function takesAnyFile(): SQL {
  if (PHOTO_ONLY_TYPES.length === 0) return sql`1 = 1`;
  return sql`s.provider_type not in (${sql.join(
    PHOTO_ONLY_TYPES.map((type) => sql`${type}`),
    sql`, `
  )})`;
}

const recipientHoldsActiveCopy = () =>
  sql`exists (select 1 from photo_refs o join user_providers ou on ou.id = o.provider_id
    where o.photo_id = ${photoRefs.photoId} and ou.user_id = ${photoEntityOwner()} and o.status = 'active')`;

const photoRowNamesAnotherAccount = () => sql`${photos.userId} <> ${photoEntityOwner()}`;

const recipientHasStorage = () =>
  sql`exists (select 1 from user_providers s
    where s.user_id = ${photoEntityOwner()} and s.domain = 'storage' and s.status <> 'disabled'
      and (${photos.mimeType} like 'image/%' or ${takesAnyFile()}))`;

export const onOthersRecordAtItsStorage = (leaverId: string): SQL =>
  sql`${userProviders.userId} = ${leaverId} and ${photoEntityOwner()} <> ${leaverId}`;

export const waitsOnACopy = (): SQL =>
  sql`not ${recipientHoldsActiveCopy()} and (${photoRowNamesAnotherAccount()} or ${recipientHasStorage()})`;

const copyable = (): SQL =>
  sql`not ${recipientHoldsActiveCopy()} and not ${photoRowNamesAnotherAccount()} and ${recipientHasStorage()}`;

const droppable = (): SQL =>
  sql`not ${recipientHoldsActiveCopy()} and not ${photoRowNamesAnotherAccount()} and not ${recipientHasStorage()}`;

interface CopyCandidate {
  refId: string;
  photoId: string;
  fromProviderId: string;
  storageRef: string;
  fileName: string;
  mimeType: string;
  entityType: string;
  entityId: string;
  recipientId: string;
}

function copyCandidates(leaverId: string, limit: number): Promise<CopyCandidate[]> {
  return appContext()
    .asyncDb.select({
      refId: photoRefs.id,
      photoId: photoRefs.photoId,
      fromProviderId: photoRefs.providerId,
      storageRef: photoRefs.storageRef,
      fileName: photos.fileName,
      mimeType: photos.mimeType,
      entityType: photos.entityType,
      entityId: photos.entityId,
      recipientId: sql<string>`${photoEntityOwner()}`,
    })
    .from(photoRefs)
    .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
    .innerJoin(photos, eq(photos.id, photoRefs.photoId))
    .where(and(onOthersRecordAtItsStorage(leaverId), copyable()))
    .orderBy(asc(photoRefs.id))
    .limit(limit);
}

export async function droppedPhotoCounts(
  tx: AppHandle,
  leaverId: string
): Promise<Map<string, number>> {
  const rows = await tx
    .selectDistinct({ recipientId: sql<string>`${photoEntityOwner()}`, photoId: photoRefs.photoId })
    .from(photoRefs)
    .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
    .innerJoin(photos, eq(photos.id, photoRefs.photoId))
    .where(and(onOthersRecordAtItsStorage(leaverId), droppable()));
  const counts = new Map<string, number>();
  for (const row of [...rows].sort((a, b) => a.recipientId.localeCompare(b.recipientId))) {
    counts.set(row.recipientId, (counts.get(row.recipientId) ?? 0) + 1);
  }
  return counts;
}

export interface Repoint {
  leaverId: string;
  recipientId: string;
  refId: string;
  photoId: string;
  fromProviderId: string;
  targetProviderId: string;
  stored: StorageRef;
  now: Date;
}

export type RepointOutcome = 'repointed' | 'lost';

async function stillAtItsStorage(tx: AppHandle, move: Repoint): Promise<boolean> {
  await lockAll(tx, [
    {
      strength: 'share',
      rows: sql`select 1 from ${userProviders} where ${and(eq(userProviders.id, move.fromProviderId), eq(userProviders.userId, move.leaverId))}`,
    },
    {
      strength: 'update',
      rows: sql`select 1 from ${photoRefs} where ${eq(photoRefs.id, move.refId)}`,
    },
  ]);
  const held = await tx
    .select({ id: photoRefs.id })
    .from(photoRefs)
    .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
    .where(
      and(
        eq(photoRefs.id, move.refId),
        eq(photoRefs.providerId, move.fromProviderId),
        eq(userProviders.userId, move.leaverId)
      )
    );
  return held.length > 0;
}

async function recipientAlreadyHoldsIt(tx: AppHandle, move: Repoint): Promise<boolean> {
  const rows = await rawAll(
    tx,
    sql`select 1 from photo_refs o join user_providers ou on ou.id = o.provider_id
      where o.photo_id = ${move.photoId} and ou.user_id = ${move.recipientId} and o.status = 'active'`
  );
  return rows.length > 0;
}

export function repointToRecipient(move: Repoint): Promise<RepointOutcome> {
  return appContext().asyncDb.transaction(async (tx) => {
    if (!(await stillAtItsStorage(tx, move))) return 'lost';
    if (await recipientAlreadyHoldsIt(tx, move)) return 'lost';
    await tx
      .delete(photoRefs)
      .where(
        and(
          eq(photoRefs.photoId, move.photoId),
          eq(photoRefs.providerId, move.targetProviderId),
          ne(photoRefs.status, 'active')
        )
      );
    await tx
      .update(photoRefs)
      .set({
        providerId: move.targetProviderId,
        storageRef: move.stored.externalId,
        externalUrl: move.stored.externalUrl ?? null,
        status: 'active',
        errorMessage: null,
        retryCount: 0,
        syncedAt: move.now,
      })
      .where(and(eq(photoRefs.id, move.refId), eq(photoRefs.providerId, move.fromProviderId)));
    return 'repointed';
  });
}

function failureCode(error: unknown): string {
  if (isSyncError(error)) return error.code;
  return error instanceof Error ? error.name : 'unknown';
}

async function readFromItsStorage(leaverId: string, photo: CopyCandidate): Promise<Buffer> {
  const source = await getStorageProviderRegistry().getProvider(photo.fromProviderId, leaverId);
  return withTimeout(
    source.download(
      { providerType: source.type, externalId: photo.storageRef },
      { maxBytes: MAX_FILE_SIZE }
    ),
    OPERATION_TIMEOUTS.DOWNLOAD,
    'Photo copy download'
  );
}

async function writeToRecipient(
  photo: CopyCandidate,
  targetProviderId: string,
  category: PhotoCategory,
  buffer: Buffer
): Promise<{ dest: StorageProvider; stored: StorageRef }> {
  const registry = getStorageProviderRegistry();
  const dest = await registry.getProvider(targetProviderId, photo.recipientId);
  const pathHint = await registry.resolveProviderFolderPath(
    targetProviderId,
    photo.recipientId,
    category
  );
  const stored = await withTimeout(
    dest.upload({
      fileName: photo.fileName,
      buffer,
      mimeType: photo.mimeType,
      entityType: photo.entityType,
      entityId: photo.entityId,
      pathHint,
    }),
    OPERATION_TIMEOUTS.DOWNLOAD,
    'Photo copy upload'
  );
  return { dest, stored };
}

async function removeUnusedUpload(
  dest: StorageProvider,
  stored: StorageRef,
  photo: CopyCandidate
): Promise<void> {
  try {
    await dest.delete({ providerType: dest.type, externalId: stored.externalId });
  } catch (error) {
    logger.warn('Account deletion photo copy: could not remove an unused copy', {
      refId: photo.refId,
      photoId: photo.photoId,
      code: failureCode(error),
    });
  }
}

async function copyOne(leaverId: string, photo: CopyCandidate, now: Date): Promise<boolean> {
  const category = ENTITY_TO_CATEGORY[photo.entityType];
  if (!category) return false;
  const targetProviderId = await copyTarget(
    {
      photo_id: photo.photoId,
      user_id: photo.recipientId,
      entity_type: photo.entityType,
      entity_id: photo.entityId,
      mime_type: photo.mimeType,
    },
    category
  );
  if (!targetProviderId) return false;
  const buffer = await readFromItsStorage(leaverId, photo);
  const { dest, stored } = await writeToRecipient(photo, targetProviderId, category, buffer);
  const outcome = await repointToRecipient({
    leaverId,
    recipientId: photo.recipientId,
    refId: photo.refId,
    photoId: photo.photoId,
    fromProviderId: photo.fromProviderId,
    targetProviderId,
    stored,
    now,
  });
  if (outcome === 'lost') await removeUnusedUpload(dest, stored, photo);
  return outcome === 'repointed';
}

export async function copyLeaverPhotos(
  leaverId: string,
  now = new Date(),
  limit = PHOTO_COPY_BATCH
): Promise<number> {
  let copied = 0;
  for (const photo of await copyCandidates(leaverId, limit)) {
    try {
      if (await copyOne(leaverId, photo, now)) copied++;
    } catch (error) {
      logger.warn('Account deletion photo copy failed; the purge waits for it', {
        refId: photo.refId,
        photoId: photo.photoId,
        code: failureCode(error),
      });
    }
  }
  return copied;
}

interface PendingAccount {
  id: string;
  dueAt: Date | null;
}

function pendingPage(now: Date, after: PendingAccount | null): Promise<PendingAccount[]> {
  const pastCursor =
    after?.dueAt == null
      ? undefined
      : or(
          gt(users.deletionDueAt, after.dueAt),
          and(eq(users.deletionDueAt, after.dueAt), gt(users.id, after.id))
        );
  return appContext()
    .asyncDb.select({ id: users.id, dueAt: users.deletionDueAt })
    .from(users)
    .where(and(gt(users.deletionDueAt, now), ne(users.id, DEMO_USER_ID), pastCursor))
    .orderBy(asc(users.deletionDueAt), asc(users.id))
    .limit(PENDING_ACCOUNTS_PAGE);
}

export async function copyPhotosForPendingDeletions(now = new Date()): Promise<number> {
  let copied = 0;
  let after: PendingAccount | null = null;
  for (;;) {
    const page = await pendingPage(now, after);
    for (const account of page) copied += await copyLeaverPhotos(account.id, now);
    if (page.length < PENDING_ACCOUNTS_PAGE) return copied;
    after = page[page.length - 1] ?? null;
  }
}
