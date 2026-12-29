import { sql } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { rawAll } from '../../db/dialect';
import type { UserProvider } from '../../db/schema';
import { NotFoundError, ValidationError } from '../../errors';
import type { PhotoCategory } from '../../types';
import { extractErrorMessage } from '../../utils/error-handling';
import { logger } from '../../utils/logger';
import { getStorageProviderRegistry } from '../providers/domains/storage/registry';
import type { StorageProvider } from '../providers/domains/storage/storage-provider';
import {
  capabilitiesOf,
  ENTITY_TO_CATEGORY,
  isImageMimeType,
} from '../providers/domains/storage/storage-provider';
import { handOverRules } from '../transfers/hand-over-rules';
import { copiedToOwner, handedOver, stillValid } from '../transfers/hand-over-sql';
import { dropStaleHandOvers } from './hand-over-source';
import { addPendingBackupRefs } from './photo-service';

interface Waiting {
  photo_id: string;
  user_id: string;
  entity_type: string;
  entity_id: string;
  mime_type: string;
}

function skippable(error: unknown): boolean {
  return error instanceof ValidationError || error instanceof NotFoundError;
}

async function preferredTarget(photo: Waiting, category: PhotoCategory): Promise<string | null> {
  try {
    const chosen = await getStorageProviderRegistry().getDefaultProvider(photo.user_id, category);
    return acceptsFile(chosen.provider, photo) ? chosen.providerId : null;
  } catch (error) {
    if (!skippable(error)) throw error;
    return null;
  }
}

async function takesTheFile(row: UserProvider, photo: Waiting): Promise<boolean> {
  try {
    return acceptsFile(await getStorageProviderRegistry().createProviderInstance(row), photo);
  } catch (error) {
    if (!skippable(error)) throw error;
    return false;
  }
}

const acceptsFile = (provider: StorageProvider, photo: Waiting) =>
  capabilitiesOf(provider).arbitraryFiles || isImageMimeType(photo.mime_type);

export async function* usableTargets(
  photo: Waiting,
  category: PhotoCategory
): AsyncGenerator<string> {
  const preferred = await preferredTarget(photo, category);
  if (preferred) yield preferred;
  const rows = await getStorageProviderRegistry().getProvidersByDomain(photo.user_id, 'storage');
  for (const row of rows.filter((r) => r.status !== 'disabled' && r.id !== preferred).sort(byAge)) {
    if (await takesTheFile(row, photo)) yield row.id;
  }
}

export async function copyTarget(photo: Waiting, category: PhotoCategory): Promise<string | null> {
  for await (const target of usableTargets(photo, category)) return target;
  return null;
}

function byAge(a: UserProvider, b: UserProvider): number {
  return (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) || a.id.localeCompare(b.id);
}

export async function queueHandOverCopies(limit: number): Promise<void> {
  const waiting = await rawAll<Waiting>(
    appContext().asyncDb,
    sql`select r.photo_id, p.user_id, p.entity_type, p.entity_id, p.mime_type, max(h.created_at) as handed_at
      from ${handedOver}
      where ${stillValid} and not ${copiedToOwner(sql``)}
        and exists (select 1 from user_providers ws where ws.user_id = p.user_id
          and ws.domain = 'storage' and ws.status <> 'disabled')
      group by r.photo_id, p.user_id, p.entity_type, p.entity_id, p.mime_type
      order by handed_at desc, r.photo_id limit ${limit}`
  );
  for (const photo of waiting) {
    const category = ENTITY_TO_CATEGORY[photo.entity_type];
    if (!category) continue;
    const owned = {
      id: photo.photo_id,
      userId: photo.user_id,
      entityType: photo.entity_type,
      entityId: photo.entity_id,
      mimeType: photo.mime_type,
    };
    try {
      await addPendingBackupRefs(owned, category);
    } catch (error) {
      if (!skippable(error)) throw error;
    }
    const providerId = await copyTarget(photo, category);
    if (!providerId) {
      logger.debug('Photo hand-over: no storage to copy into yet', { photoId: photo.photo_id });
      continue;
    }
    const refs = await repos().photoRefs.findAllByPhotos([photo.photo_id]);
    if (refs.some((ref) => ref.providerId === providerId)) continue;
    await repos().photoRefs.createIfCarOwned(owned, {
      photoId: photo.photo_id,
      providerId,
      storageRef: '',
      status: 'pending',
    });
  }
}

interface Finished {
  ref_id: string;
  provider_id: string;
  storage_ref: string;
  from_user_id: string;
}

export async function finishHandOvers(limit: number): Promise<void> {
  await dropStaleHandOvers();
  const finished = await rawAll<Finished>(
    appContext().asyncDb,
    sql`select h.ref_id, r.provider_id, r.storage_ref, t.from_user_id from ${handedOver}
      where ${stillValid} and ${copiedToOwner(sql` and o.status = 'active'`)} limit ${limit}`
  );
  const deleteOriginals = handOverRules().copiedOriginals === 'delete';
  for (const ref of finished) {
    if (deleteOriginals) await deleteOriginal(ref);
    await repos().photoRefs.deleteByIds([ref.ref_id]);
  }
}

async function deleteOriginal(ref: Finished): Promise<void> {
  try {
    const provider = await getStorageProviderRegistry().getProvider(
      ref.provider_id,
      ref.from_user_id
    );
    await provider.delete({ providerType: provider.type, externalId: ref.storage_ref });
  } catch (error) {
    logger.warn('Photo hand-over: could not remove the original copy', {
      refId: ref.ref_id,
      error: extractErrorMessage(error),
    });
  }
}
