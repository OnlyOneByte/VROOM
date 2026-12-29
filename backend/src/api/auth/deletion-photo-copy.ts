import { createId } from '@paralleldrive/cuid2';
import { and, asc, eq, gt, ne, or, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import type { AppHandle } from '../../db/handle';
import { type LockTarget, lockAll } from '../../db/row-locks';
import {
  expenses,
  insuranceClaims,
  insurancePolicies,
  odometerEntries,
  photoRefs,
  photos,
  type UserProvider,
  userProviders,
  users,
  vehicles,
} from '../../db/schema';
import { isSyncError } from '../../errors';
import { logger } from '../../utils/logger';
import { OPERATION_TIMEOUTS, withTimeout } from '../../utils/timeout';
import { usableTargets } from '../photos/hand-overs';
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

export interface DeletionRequest {
  id: string;
  dueAt: Date;
}

const resumeAfter = new Map<string, string>();

const cursorKey = (request: DeletionRequest) => `${request.id}:${request.dueAt.getTime()}`;

const ownerOfCar = (car: SQL) =>
  sql`(select ${vehicles.userId} from ${vehicles} where ${vehicles.id} = ${car})`;

const carOf = (table: typeof expenses | typeof odometerEntries, entityId: SQL) =>
  sql`(select ${table.vehicleId} from ${table} where ${table.id} = ${entityId})`;

export function photoEntityOwner(): SQL {
  const entityId = sql`${photos.entityId}`;
  const policyOwner = sql`(select ${insurancePolicies.userId} from ${insurancePolicies} where ${insurancePolicies.id} = ${photos.entityId})`;
  const claimOwner = sql`(select ${insurancePolicies.userId} from ${insuranceClaims} inner join ${insurancePolicies} on ${eq(insurancePolicies.id, insuranceClaims.policyId)} where ${insuranceClaims.id} = ${photos.entityId})`;
  const byEntity = sql`case ${photos.entityType}
    when 'vehicle' then ${ownerOfCar(entityId)}
    when 'expense' then ${ownerOfCar(carOf(expenses, entityId))}
    when 'odometer_entry' then ${ownerOfCar(carOf(odometerEntries, entityId))}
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

const recipientHoldsReadableCopy = () =>
  sql`exists (select 1 from photo_refs o join user_providers ou on ou.id = o.provider_id
    where o.photo_id = ${photoRefs.photoId} and ou.user_id = ${photoEntityOwner()} and o.status = 'active'
      and ou.status not in ('needs_reauth', 'error'))`;

const photoRowNamesAnotherAccount = () => sql`${photos.userId} <> ${photoEntityOwner()}`;

const recipientHasStorage = () =>
  sql`exists (select 1 from user_providers s
    where s.user_id = ${photoEntityOwner()} and s.domain = 'storage' and s.status <> 'disabled'
      and (${photos.mimeType} like 'image/%' or ${takesAnyFile()}))`;

export const onOthersRecordAtItsStorage = (leaverId: string): SQL =>
  sql`${userProviders.userId} = ${leaverId} and ${photoEntityOwner()} <> ${leaverId}`;

const waitsOnACopy = (): SQL =>
  sql`not ${recipientHoldsReadableCopy()} and (${photoRowNamesAnotherAccount()} or ${recipientHasStorage()})`;

const copyable = (): SQL =>
  sql`not ${recipientHoldsReadableCopy()} and not ${photoRowNamesAnotherAccount()} and ${recipientHasStorage()}`;

const droppable = (): SQL =>
  sql`not ${recipientHoldsReadableCopy()} and not ${photoRowNamesAnotherAccount()} and not ${recipientHasStorage()}`;

const asFlag = (condition: SQL) => sql<number>`case when ${condition} then 1 else 0 end`;

function recipientsAtItsStorage(leaverId: string): SQL {
  return sql`select ${photoEntityOwner()} from ${photoRefs}
    inner join ${userProviders} on ${eq(userProviders.id, photoRefs.providerId)}
    inner join ${photos} on ${eq(photos.id, photoRefs.photoId)}
    where ${onOthersRecordAtItsStorage(leaverId)}`;
}

export function recipientLocks(leaverId: string): LockTarget[] {
  const recipients = recipientsAtItsStorage(leaverId);
  const photosAtItsStorage = sql`select r.photo_id from photo_refs r join user_providers up on up.id = r.provider_id where up.user_id = ${leaverId}`;
  return [
    {
      strength: 'share',
      rows: sql`select 1 from user_providers rs where rs.domain = 'storage' and rs.user_id in (${recipients}) order by rs.id`,
    },
    {
      strength: 'update',
      rows: sql`select 1 from users ru where ru.id in (${recipients}) order by ru.id`,
    },
    {
      strength: 'share',
      rows: sql`select 1 from ${photos} where ${photos.id} in (${photosAtItsStorage}) and ${photoEntityOwner()} <> ${leaverId} order by ${photos.id}`,
    },
  ];
}

export interface OthersPhotosAtItsStorage {
  waiting: boolean;
  dropped: Map<string, number>;
}

export async function othersPhotosAtItsStorage(
  tx: AppHandle,
  leaverId: string
): Promise<OthersPhotosAtItsStorage> {
  const rows = await tx
    .select({
      photoId: photoRefs.photoId,
      recipientId: sql<string>`${photoEntityOwner()}`,
      waits: asFlag(waitsOnACopy()),
      drops: asFlag(droppable()),
    })
    .from(photoRefs)
    .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
    .innerJoin(photos, eq(photos.id, photoRefs.photoId))
    .where(onOthersRecordAtItsStorage(leaverId));
  const dropping = new Map<string, Set<string>>();
  for (const row of rows) {
    if (Number(row.drops) !== 1) continue;
    const seen = dropping.get(row.recipientId) ?? new Set<string>();
    dropping.set(row.recipientId, seen.add(row.photoId));
  }
  const recipients = [...dropping.keys()].sort();
  return {
    waiting: rows.some((row) => Number(row.waits) === 1),
    dropped: new Map(recipients.map((id) => [id, dropping.get(id)?.size ?? 0])),
  };
}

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

function copyCandidates(
  leaverId: string,
  after: string | undefined,
  limit: number
): Promise<CopyCandidate[]> {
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
    .where(
      and(
        onOthersRecordAtItsStorage(leaverId),
        copyable(),
        after === undefined ? undefined : gt(photoRefs.id, after)
      )
    )
    .orderBy(asc(photoRefs.id))
    .limit(limit);
}

type Waiting = Pick<CopyCandidate, 'refId' | 'photoId' | 'fromProviderId' | 'recipientId'>;

async function stillWaiting(
  db: AppHandle,
  request: DeletionRequest,
  photo: Waiting
): Promise<boolean> {
  const rows = await db
    .select({ id: photoRefs.id })
    .from(photoRefs)
    .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
    .innerJoin(photos, eq(photos.id, photoRefs.photoId))
    .innerJoin(users, eq(users.id, userProviders.userId))
    .where(
      and(
        eq(photoRefs.id, photo.refId),
        eq(photoRefs.providerId, photo.fromProviderId),
        eq(users.id, request.id),
        eq(users.deletionDueAt, request.dueAt),
        sql`${photoEntityOwner()} = ${photo.recipientId}`,
        copyable()
      )
    );
  return rows.length > 0;
}

export interface Repoint {
  request: DeletionRequest;
  recipientId: string;
  refId: string;
  photoId: string;
  entityType: string;
  entityId: string;
  fromProviderId: string;
  target: UserProvider;
  stored: StorageRef;
  now: Date;
}

export type RepointOutcome = 'repointed' | 'lost';

function carOfEntity(entityType: string, entityId: string): SQL | null {
  if (entityType === 'vehicle') return sql`${entityId}`;
  if (entityType === 'expense') return carOf(expenses, sql`${entityId}`);
  if (entityType === 'odometer_entry') return carOf(odometerEntries, sql`${entityId}`);
  return null;
}

function repointLocks(move: Repoint): LockTarget[] {
  const car = carOfEntity(move.entityType, move.entityId);
  const providerRow = (id: string): LockTarget => ({
    strength: 'share',
    rows: sql`select 1 from ${userProviders} where ${eq(userProviders.id, id)}`,
  });
  return [
    ...(car
      ? [
          {
            strength: 'share' as const,
            rows: sql`select 1 from ${vehicles} where ${vehicles.id} = ${car}`,
          },
        ]
      : []),
    ...[move.fromProviderId, move.target.id].sort().map(providerRow),
    {
      strength: 'share',
      rows: sql`select 1 from ${users} where ${eq(users.id, move.request.id)}`,
    },
    { strength: 'share', rows: sql`select 1 from ${photos} where ${eq(photos.id, move.photoId)}` },
    {
      strength: 'update',
      rows: sql`select 1 from ${photoRefs} where ${eq(photoRefs.id, move.refId)}`,
    },
  ];
}

async function sameDestination(tx: AppHandle, move: Repoint): Promise<boolean> {
  const [row] = await tx
    .select({
      userId: userProviders.userId,
      domain: userProviders.domain,
      providerType: userProviders.providerType,
      status: userProviders.status,
      config: userProviders.config,
      credentials: userProviders.credentials,
    })
    .from(userProviders)
    .where(eq(userProviders.id, move.target.id));
  return (
    row !== undefined &&
    row.userId === move.recipientId &&
    row.domain === 'storage' &&
    row.status !== 'disabled' &&
    row.providerType === move.target.providerType &&
    row.credentials === move.target.credentials &&
    JSON.stringify(row.config) === JSON.stringify(move.target.config)
  );
}

async function activeAtTarget(tx: AppHandle, move: Repoint): Promise<boolean> {
  const rows = await tx
    .select({ id: photoRefs.id })
    .from(photoRefs)
    .where(
      and(
        eq(photoRefs.photoId, move.photoId),
        eq(photoRefs.providerId, move.target.id),
        eq(photoRefs.status, 'active')
      )
    );
  return rows.length > 0;
}

async function stillTheSameMove(tx: AppHandle, move: Repoint): Promise<boolean> {
  return (
    (await stillWaiting(tx, move.request, move)) &&
    (await sameDestination(tx, move)) &&
    !(await activeAtTarget(tx, move))
  );
}

export function repointToRecipient(move: Repoint): Promise<RepointOutcome> {
  return appContext().asyncDb.transaction(async (tx) => {
    await lockAll(tx, repointLocks(move));
    if (!(await stillTheSameMove(tx, move))) return 'lost';
    await tx
      .delete(photoRefs)
      .where(and(eq(photoRefs.photoId, move.photoId), eq(photoRefs.providerId, move.target.id)));
    await tx.insert(photoRefs).values({
      id: createId(),
      photoId: move.photoId,
      providerId: move.target.id,
      storageRef: move.stored.externalId,
      externalUrl: move.stored.externalUrl ?? null,
      status: 'active',
      retryCount: 0,
      syncedAt: move.now,
    });
    await tx.delete(photoRefs).where(eq(photoRefs.id, move.refId));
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

interface Written {
  dest: StorageProvider;
  stored: StorageRef;
}

async function writeToRecipient(
  photo: CopyCandidate,
  target: UserProvider,
  category: PhotoCategory,
  buffer: Buffer
): Promise<Written> {
  const registry = getStorageProviderRegistry();
  const dest = await registry.getProvider(target.id, photo.recipientId, [target]);
  const pathHint = await registry.resolveProviderFolderPath(target.id, photo.recipientId, category);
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

async function removeUnusedUpload(written: Written, photo: CopyCandidate): Promise<void> {
  try {
    await written.dest.delete({
      providerType: written.dest.type,
      externalId: written.stored.externalId,
    });
  } catch (error) {
    logger.warn('Account deletion photo copy: could not remove an unused copy', {
      refId: photo.refId,
      photoId: photo.photoId,
      code: failureCode(error),
    });
  }
}

async function destinationsFor(
  photo: CopyCandidate,
  category: PhotoCategory
): Promise<UserProvider[]> {
  const rows = await getStorageProviderRegistry().getProvidersByDomain(
    photo.recipientId,
    'storage'
  );
  const holding = new Set(
    (
      await appContext()
        .asyncDb.select({ providerId: photoRefs.providerId })
        .from(photoRefs)
        .where(and(eq(photoRefs.photoId, photo.photoId), eq(photoRefs.status, 'active')))
    ).map((ref) => ref.providerId)
  );
  const targets: UserProvider[] = [];
  const waiting = {
    photo_id: photo.photoId,
    user_id: photo.recipientId,
    entity_type: photo.entityType,
    entity_id: photo.entityId,
    mime_type: photo.mimeType,
  };
  for await (const id of usableTargets(waiting, category)) {
    const row = rows.find((candidate) => candidate.id === id);
    if (row && !holding.has(id)) targets.push(row);
  }
  return targets;
}

async function copyInto(
  request: DeletionRequest,
  photo: CopyCandidate,
  target: UserProvider,
  written: Written,
  now: Date
): Promise<boolean> {
  const outcome = await repointToRecipient({
    request,
    recipientId: photo.recipientId,
    refId: photo.refId,
    photoId: photo.photoId,
    entityType: photo.entityType,
    entityId: photo.entityId,
    fromProviderId: photo.fromProviderId,
    target,
    stored: written.stored,
    now,
  });
  if (outcome === 'lost') await removeUnusedUpload(written, photo);
  return outcome === 'repointed';
}

async function copyOne(
  request: DeletionRequest,
  photo: CopyCandidate,
  now: Date
): Promise<boolean> {
  const category = ENTITY_TO_CATEGORY[photo.entityType];
  if (!category) return false;
  const db = appContext().asyncDb;
  if (!(await stillWaiting(db, request, photo))) return false;
  const targets = await destinationsFor(photo, category);
  if (targets.length === 0) return false;
  const buffer = await readFromItsStorage(request.id, photo);
  let failure: unknown = null;
  for (const target of targets) {
    if (!(await stillWaiting(db, request, photo))) return false;
    let written: Written;
    try {
      written = await writeToRecipient(photo, target, category, buffer);
    } catch (error) {
      failure = error;
      logger.warn('Account deletion photo copy: a destination refused the copy', {
        refId: photo.refId,
        providerId: target.id,
        code: failureCode(error),
      });
      continue;
    }
    return copyInto(request, photo, target, written, now);
  }
  throw failure;
}

async function nextCandidates(request: DeletionRequest, limit: number): Promise<CopyCandidate[]> {
  const key = cursorKey(request);
  const after = resumeAfter.get(key);
  let page = await copyCandidates(request.id, after, limit);
  if (page.length === 0 && after !== undefined)
    page = await copyCandidates(request.id, undefined, limit);
  const last = page.at(-1);
  if (page.length < limit || !last) resumeAfter.delete(key);
  else resumeAfter.set(key, last.refId);
  return page;
}

export async function copyLeaverPhotos(
  request: DeletionRequest,
  now = new Date(),
  limit = PHOTO_COPY_BATCH
): Promise<number> {
  let copied = 0;
  for (const photo of await nextCandidates(request, limit)) {
    try {
      if (await copyOne(request, photo, now)) copied++;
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
    for (const account of page) {
      if (account.dueAt)
        copied += await copyLeaverPhotos({ id: account.id, dueAt: account.dueAt }, now);
    }
    if (page.length < PENDING_ACCOUNTS_PAGE) return copied;
    after = page[page.length - 1] ?? null;
  }
}
