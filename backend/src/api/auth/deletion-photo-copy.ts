import { createHash } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import { and, asc, type Column, eq, gt, isNotNull, ne, or, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import type { AppHandle } from '../../db/handle';
import { type LockTarget, lockAll, lockRows, lockTargets } from '../../db/row-locks';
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
import { isSyncError, NotFoundError, ValidationError } from '../../errors';
import { logger } from '../../utils/logger';
import { OPERATION_TIMEOUTS, withTimeout } from '../../utils/timeout';
import { MAX_FILE_SIZE } from '../photos/photo-service';
import { getStorageProviderRegistry } from '../providers/domains/storage/registry';
import {
  capabilitiesOf,
  ENTITY_TO_CATEGORY,
  isImageMimeType,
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

const recipientHoldsReadableCopy = () =>
  sql`exists (select 1 from photo_refs o join user_providers ou on ou.id = o.provider_id
    where o.photo_id = ${photoRefs.photoId} and ou.user_id = ${photoEntityOwner()} and o.status = 'active' and o.storage_ref <> ''
      and ou.status not in ('needs_reauth', 'error'))`;

const photoRowNamesAnotherAccount = () => sql`${photos.userId} <> ${photoEntityOwner()}`;

const recipientHasStorage = () =>
  sql`exists (select 1 from user_providers s
    where s.user_id = ${photoEntityOwner()} and s.domain = 'storage' and s.status <> 'disabled')`;

export const onOthersRecordAtItsStorage = (leaverId: string): SQL =>
  sql`${userProviders.userId} = ${leaverId} and ${photoEntityOwner()} <> ${leaverId}`;

const waitsOnACopy = (): SQL =>
  sql`not ${recipientHoldsReadableCopy()} and (${photoRowNamesAnotherAccount()} or ${recipientHasStorage()})`;

const namesAStoredObject = (): SQL =>
  sql`${photoRefs.status} = 'active' and ${photoRefs.storageRef} <> ''`;

const copyable = (): SQL =>
  sql`${namesAStoredObject()} and not ${recipientHoldsReadableCopy()} and not ${photoRowNamesAnotherAccount()} and ${recipientHasStorage()}`;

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

export async function holdsAnyPhoto(tx: AppHandle, leaverId: string): Promise<boolean> {
  const held = await tx
    .select({ id: photoRefs.id })
    .from(photoRefs)
    .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
    .where(eq(userProviders.userId, leaverId))
    .limit(1);
  return held.length > 0;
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

type Waiting = Pick<
  CopyCandidate,
  'refId' | 'photoId' | 'fromProviderId' | 'storageRef' | 'recipientId'
>;

type Checkpoint = 'go' | 'moved' | 'cancelled' | 'unusable target';

const UNHEALTHY_STATUSES = ['disabled', 'needs_reauth', 'error'];

function refStillWaits(db: AppHandle, leaverId: string, photo: Waiting) {
  return db
    .select({ id: photoRefs.id })
    .from(photoRefs)
    .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
    .innerJoin(photos, eq(photos.id, photoRefs.photoId))
    .where(
      and(
        eq(photoRefs.id, photo.refId),
        eq(photoRefs.providerId, photo.fromProviderId),
        eq(photoRefs.storageRef, photo.storageRef),
        eq(userProviders.userId, leaverId),
        sql`${photoEntityOwner()} = ${photo.recipientId}`,
        copyable()
      )
    );
}

interface DestinationRow {
  userId: string | null;
  domain: string | null;
  providerType: string | null;
  status: string | null;
  config: UserProvider['config'] | null;
  credentials: string | null;
}

const destinationField = <C extends Column>(column: C, targetId: string) =>
  sql`(select ${column} from ${userProviders} where ${userProviders.id} = ${targetId})`.mapWith(
    column
  );

function destinationOf(id: string) {
  return {
    userId: destinationField(userProviders.userId, id),
    domain: destinationField(userProviders.domain, id),
    providerType: destinationField(userProviders.providerType, id),
    status: destinationField(userProviders.status, id),
    config: destinationField(userProviders.config, id),
    credentials: destinationField(userProviders.credentials, id),
  };
}

function isSameDestination(row: DestinationRow, recipientId: string, target: UserProvider) {
  return (
    row.userId === recipientId &&
    row.domain === 'storage' &&
    row.status !== null &&
    !UNHEALTHY_STATUSES.includes(row.status) &&
    row.providerType === target.providerType &&
    row.credentials === target.credentials &&
    JSON.stringify(row.config) === JSON.stringify(target.config)
  );
}

function requestAndRef(db: AppHandle, request: DeletionRequest, photo: Waiting) {
  return {
    dueAt: users.deletionDueAt,
    waits: asFlag(sql`exists ${refStillWaits(db, request.id, photo)}`),
  };
}

function requestVerdict(
  row: { dueAt: Date | null; waits: number } | undefined,
  request: DeletionRequest
): Checkpoint {
  if (!row || row.dueAt?.getTime() !== request.dueAt.getTime()) return 'cancelled';
  return Number(row.waits) === 1 ? 'go' : 'moved';
}

async function checkpoint(
  db: AppHandle,
  request: DeletionRequest,
  photo: Waiting,
  target?: UserProvider
): Promise<Checkpoint> {
  if (target === undefined) {
    const [row] = await db
      .select(requestAndRef(db, request, photo))
      .from(users)
      .where(eq(users.id, request.id));
    return requestVerdict(row, request);
  }
  const [row] = await db
    .select({ ...requestAndRef(db, request, photo), ...destinationOf(target.id) })
    .from(users)
    .where(eq(users.id, request.id));
  const verdict = requestVerdict(row, request);
  if (verdict !== 'go' || !row) return verdict;
  return isSameDestination(row, photo.recipientId, target) ? 'go' : 'unusable target';
}

export interface Repoint {
  request: DeletionRequest;
  recipientId: string;
  refId: string;
  photoId: string;
  entityType: string;
  entityId: string;
  fromProviderId: string;
  storageRef: string;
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

const sourceRefRow = (refId: string) =>
  sql`select 1 from ${photoRefs} where ${eq(photoRefs.id, refId)}`;

function repointLocks(move: Repoint): LockTarget[] {
  const car = carOfEntity(move.entityType, move.entityId);
  const providerRow = (id: string) =>
    sql`select 1 from ${userProviders} where ${eq(userProviders.id, id)}`;
  return [
    ...lockTargets('share', [
      ...(car ? [sql`select 1 from ${vehicles} where ${vehicles.id} = ${car}`] : []),
      providerRow(move.target.id),
      providerRow(move.fromProviderId),
      sql`select 1 from ${users} where ${eq(users.id, move.request.id)}`,
      sql`select 1 from ${photos} where ${eq(photos.id, move.photoId)}`,
    ]),
    { strength: 'update', rows: sourceRefRow(move.refId) },
  ];
}

async function activeAtTarget(tx: AppHandle, move: Repoint): Promise<boolean> {
  const rows = await tx
    .select({ id: photoRefs.id })
    .from(photoRefs)
    .where(
      and(
        eq(photoRefs.photoId, move.photoId),
        eq(photoRefs.providerId, move.target.id),
        namesAStoredObject()
      )
    );
  return rows.length > 0;
}

async function stillTheSameMove(tx: AppHandle, move: Repoint): Promise<boolean> {
  return (
    (await checkpoint(tx, move.request, move, move.target)) === 'go' &&
    !(await activeAtTarget(tx, move))
  );
}

export class RepointNotConfirmed extends Error {
  constructor(cause: unknown) {
    super('The photo copy repoint ran but its commit was not confirmed', { cause });
    this.name = 'RepointNotConfirmed';
  }
}

export async function repointToRecipient(move: Repoint): Promise<RepointOutcome> {
  let wrote = false;
  try {
    return await appContext().asyncDb.transaction(async (tx) => {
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
      wrote = true;
      return 'repointed';
    });
  } catch (error) {
    throw wrote ? new RepointNotConfirmed(error) : error;
  }
}

function failureCode(error: unknown): string {
  if (isSyncError(error)) return error.code;
  return error instanceof Error ? error.name : 'unknown';
}

async function openItsStorage(leaverId: string, photo: CopyCandidate): Promise<StorageProvider> {
  return getStorageProviderRegistry().getProvider(photo.fromProviderId, leaverId);
}

function fetchObject(
  provider: StorageProvider,
  externalId: string,
  operation: string
): Promise<Buffer> {
  return withTimeout(
    provider.download({ providerType: provider.type, externalId }, { maxBytes: MAX_FILE_SIZE }),
    OPERATION_TIMEOUTS.DOWNLOAD,
    operation
  );
}

interface Destination {
  row: UserProvider;
  dest: StorageProvider;
  pathHint: string;
}

interface Written {
  dest: StorageProvider;
  stored: StorageRef;
}

function upload(photo: CopyCandidate, target: Destination, buffer: Buffer): Promise<StorageRef> {
  return withTimeout(
    target.dest.upload({
      fileName: photo.fileName,
      buffer,
      mimeType: photo.mimeType,
      entityType: photo.entityType,
      entityId: photo.entityId,
      pathHint: target.pathHint,
    }),
    OPERATION_TIMEOUTS.DOWNLOAD,
    'Photo copy upload'
  );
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

function referencedOnceSettled(
  written: Written & { row: UserProvider },
  photo: CopyCandidate
): Promise<boolean> {
  return appContext().asyncDb.transaction(async (tx) => {
    await lockRows(tx, 'share', [sourceRefRow(photo.refId)]);
    const refs = await tx
      .select({ id: photoRefs.id })
      .from(photoRefs)
      .where(
        and(
          eq(photoRefs.photoId, photo.photoId),
          eq(photoRefs.providerId, written.row.id),
          eq(photoRefs.storageRef, written.stored.externalId)
        )
      );
    return refs.length > 0;
  });
}

async function mayReferenceUpload(
  written: Written & { row: UserProvider },
  photo: CopyCandidate
): Promise<boolean> {
  try {
    if (!(await referencedOnceSettled(written, photo))) return false;
  } catch (error) {
    logger.warn('Account deletion photo copy: the repoint could not be read again', {
      refId: photo.refId,
      code: failureCode(error),
    });
  }
  logger.warn('Account deletion photo copy: the repoint was not confirmed, so the copy is kept', {
    refId: photo.refId,
    photoId: photo.photoId,
  });
  return true;
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function readsBack(written: Written, photo: CopyCandidate, source: Buffer): Promise<boolean> {
  try {
    const copy = await fetchObject(written.dest, written.stored.externalId, 'Photo copy read-back');
    if (sha256(copy) === sha256(source)) return true;
    logger.warn('Account deletion photo copy: the copy read back different bytes', {
      refId: photo.refId,
      photoId: photo.photoId,
    });
  } catch (error) {
    logger.warn('Account deletion photo copy: the copy could not be read back', {
      refId: photo.refId,
      photoId: photo.photoId,
      code: failureCode(error),
    });
  }
  return false;
}

async function defaultStorageOf(
  photo: CopyCandidate,
  category: PhotoCategory
): Promise<string | null> {
  try {
    const resolved = await getStorageProviderRegistry().getDefaultProvider(
      photo.recipientId,
      category
    );
    return resolved.providerId;
  } catch (error) {
    if (error instanceof ValidationError || error instanceof NotFoundError) return null;
    throw error;
  }
}

async function heldBy(photoId: string): Promise<Set<string>> {
  const refs = await appContext()
    .asyncDb.select({ providerId: photoRefs.providerId })
    .from(photoRefs)
    .where(and(eq(photoRefs.photoId, photoId), namesAStoredObject()));
  return new Set(refs.map((ref) => ref.providerId));
}

function byAge(a: UserProvider, b: UserProvider): number {
  return (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) || a.id.localeCompare(b.id);
}

async function targetsInTurn(
  photo: CopyCandidate,
  preferred: string | null
): Promise<UserProvider[]> {
  const rows = await getStorageProviderRegistry().getProvidersByDomain(
    photo.recipientId,
    'storage'
  );
  const holding = await heldBy(photo.photoId);
  const defaultFirst = (row: UserProvider) => (row.id === preferred ? 0 : 1);
  return rows
    .filter((row) => !UNHEALTHY_STATUSES.includes(row.status) && !holding.has(row.id))
    .sort((a, b) => defaultFirst(a) - defaultFirst(b) || byAge(a, b));
}

const acceptsFile = (dest: StorageProvider, photo: CopyCandidate) =>
  capabilitiesOf(dest).arbitraryFiles || isImageMimeType(photo.mimeType);

async function openDestination(
  row: UserProvider,
  photo: CopyCandidate,
  category: PhotoCategory
): Promise<Destination | null> {
  const registry = getStorageProviderRegistry();
  const dest = await registry.createProviderInstance(row);
  if (!acceptsFile(dest, photo)) return null;
  const pathHint = await registry.resolveProviderFolderPath(row.id, photo.recipientId, category);
  return { row, dest, pathHint };
}

async function* destinationsFor(
  photo: CopyCandidate,
  category: PhotoCategory,
  preferred: string | null
): AsyncGenerator<Destination> {
  for (const row of await targetsInTurn(photo, preferred)) {
    let opened: Destination | null;
    try {
      opened = await openDestination(row, photo, category);
    } catch (error) {
      logger.warn('Account deletion photo copy: a destination could not be opened', {
        refId: photo.refId,
        providerId: row.id,
        code: failureCode(error),
      });
      if (row.id === preferred) return;
      continue;
    }
    if (opened) yield opened;
  }
}

async function refusedBeforeRepoint(
  request: DeletionRequest,
  photo: CopyCandidate,
  written: Written & { row: UserProvider },
  source: Buffer
): Promise<CopyResult | null> {
  const beforeReadBack = halted(
    await checkpoint(appContext().asyncDb, request, photo, written.row)
  );
  if (beforeReadBack) return beforeReadBack;
  return (await readsBack(written, photo, source)) ? null : 'skipped';
}

async function settle(
  request: DeletionRequest,
  photo: CopyCandidate,
  written: Written & { row: UserProvider },
  source: Buffer,
  now: Date
): Promise<CopyResult> {
  let refused: CopyResult | null;
  try {
    refused = await refusedBeforeRepoint(request, photo, written, source);
  } catch (error) {
    await removeUnusedUpload(written, photo);
    throw error;
  }
  if (refused) {
    await removeUnusedUpload(written, photo);
    return refused;
  }
  let outcome: RepointOutcome;
  try {
    outcome = await repointToRecipient({
      request,
      recipientId: photo.recipientId,
      refId: photo.refId,
      photoId: photo.photoId,
      entityType: photo.entityType,
      entityId: photo.entityId,
      fromProviderId: photo.fromProviderId,
      storageRef: photo.storageRef,
      target: written.row,
      stored: written.stored,
      now,
    });
  } catch (error) {
    if (!(error instanceof RepointNotConfirmed) || !(await mayReferenceUpload(written, photo)))
      await removeUnusedUpload(written, photo);
    throw error;
  }
  if (outcome === 'repointed') return 'copied';
  await removeUnusedUpload(written, photo);
  return 'skipped';
}

type CopyResult = 'copied' | 'skipped' | 'cancelled';

const halted = (step: Checkpoint): CopyResult | null =>
  step === 'go' ? null : step === 'cancelled' ? 'cancelled' : 'skipped';

async function copyOne(
  request: DeletionRequest,
  photo: CopyCandidate,
  now: Date
): Promise<CopyResult> {
  const category = ENTITY_TO_CATEGORY[photo.entityType];
  if (!category) return 'skipped';
  const db = appContext().asyncDb;
  const atStart = halted(await checkpoint(db, request, photo));
  if (atStart) return atStart;
  const preferred = await defaultStorageOf(photo, category);
  const targets = destinationsFor(photo, category, preferred);
  let next = await targets.next();
  if (next.done) return 'skipped';
  const source = await openItsStorage(request.id, photo);
  const beforeDownload = halted(await checkpoint(db, request, photo));
  if (beforeDownload) return beforeDownload;
  const buffer = await fetchObject(source, photo.storageRef, 'Photo copy download');
  let failure: unknown = null;
  for (; !next.done; next = await targets.next()) {
    const target = next.value;
    const beforeUpload = await checkpoint(db, request, photo, target.row);
    if (beforeUpload === 'unusable target') continue;
    const stop = halted(beforeUpload);
    if (stop) return stop;
    let stored: StorageRef;
    try {
      stored = await upload(photo, target, buffer);
    } catch (error) {
      failure = error;
      logger.warn('Account deletion photo copy: a destination refused the copy', {
        refId: photo.refId,
        providerId: target.row.id,
        code: failureCode(error),
      });
      continue;
    }
    return settle(request, photo, { row: target.row, dest: target.dest, stored }, buffer, now);
  }
  if (failure) throw failure;
  return 'skipped';
}

const resumeAfter = new Map<string, { request: DeletionRequest; after: string }>();

const cursorKey = (request: DeletionRequest) => `${request.id}:${request.dueAt.getTime()}`;

async function forgetSettledCursors(): Promise<void> {
  if (resumeAfter.size === 0) return;
  const requests = await appContext()
    .asyncDb.select({ id: users.id, dueAt: users.deletionDueAt })
    .from(users)
    .where(isNotNull(users.deletionDueAt));
  const live = new Set<string>();
  for (const row of requests) if (row.dueAt) live.add(cursorKey({ id: row.id, dueAt: row.dueAt }));
  for (const key of [...resumeAfter.keys()]) if (!live.has(key)) resumeAfter.delete(key);
}

async function nextCandidates(request: DeletionRequest, limit: number): Promise<CopyCandidate[]> {
  const key = cursorKey(request);
  const after = resumeAfter.get(key)?.after;
  let page = await copyCandidates(request.id, after, limit);
  if (page.length === 0 && after !== undefined)
    page = await copyCandidates(request.id, undefined, limit);
  const last = page.at(-1);
  if (page.length < limit || !last) resumeAfter.delete(key);
  else resumeAfter.set(key, { request, after: last.refId });
  return page;
}

export async function copyLeaverPhotos(
  request: DeletionRequest,
  now = new Date(),
  limit = PHOTO_COPY_BATCH
): Promise<number> {
  let copied = 0;
  for (const photo of await nextCandidates(request, limit)) {
    let result: CopyResult = 'skipped';
    try {
      result = await copyOne(request, photo, now);
    } catch (error) {
      logger.warn('Account deletion photo copy failed; the purge waits for it', {
        refId: photo.refId,
        photoId: photo.photoId,
        code: failureCode(error),
      });
    }
    if (result === 'cancelled') break;
    if (result === 'copied') copied++;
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

async function pendingRequests(now: Date): Promise<DeletionRequest[]> {
  const pending: DeletionRequest[] = [];
  let after: PendingAccount | null = null;
  for (;;) {
    const page = await pendingPage(now, after);
    for (const account of page)
      if (account.dueAt) pending.push({ id: account.id, dueAt: account.dueAt });
    if (page.length < PENDING_ACCOUNTS_PAGE) return pending;
    after = page[page.length - 1] ?? null;
  }
}

export async function copyPhotosForPendingDeletions(now = new Date()): Promise<number> {
  await forgetSettledCursors();
  const pending = await pendingRequests(now);
  let copied = 0;
  for (const request of pending) copied += await copyLeaverPhotos(request, now);
  return copied;
}
