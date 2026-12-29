import { sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import type { PhotoRef, UserProvider } from '../../db/schema';
import { NotFoundError } from '../../errors';
import { getStorageProviderRegistry } from '../providers/domains/storage/registry';
import type { StorageProvider } from '../providers/domains/storage/storage-provider';
import { canStillFinish, handedOver, stillValid } from '../transfers/hand-over-sql';

export async function copyingFromProvider(
  providerId: string,
  now: Date,
  maxRetries: number
): Promise<boolean> {
  const [row] = await rawAll<{ id: string }>(
    appContext().asyncDb,
    sql`select h.ref_id as id from ${handedOver}
      where r.provider_id = ${providerId} and ${stillValid} and ${canStillFinish(now, maxRetries)}
      limit 1`
  );
  return Boolean(row);
}

export async function dropStaleHandOvers(): Promise<void> {
  await rawAll(
    appContext().asyncDb,
    sql`delete from photo_hand_overs where ref_id in (
      select h.ref_id from ${handedOver} where not (${stillValid}))`
  );
}

export async function handOverSourceOwner(
  refId: string,
  photoUserId: string
): Promise<string | null> {
  const [row] = await rawAll<{ owner: string }>(
    appContext().asyncDb,
    sql`select t.from_user_id as owner from ${handedOver}
      where h.ref_id = ${refId} and p.user_id = ${photoUserId} and ${stillValid}`
  );
  return row?.owner ?? null;
}

export async function providerForRef(
  ref: Pick<PhotoRef, 'id' | 'providerId'>,
  photoUserId: string,
  loaded?: UserProvider[]
): Promise<StorageProvider> {
  try {
    return await getStorageProviderRegistry().getProvider(ref.providerId, photoUserId, loaded);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    const owner = await handOverSourceOwner(ref.id, photoUserId);
    if (!owner) throw error;
    return getStorageProviderRegistry().getProvider(ref.providerId, owner);
  }
}
