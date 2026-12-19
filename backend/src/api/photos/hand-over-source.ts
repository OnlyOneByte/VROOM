import { type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import type { PhotoRef } from '../../db/schema';
import { NotFoundError } from '../../errors';
import { storageProviderRegistry } from '../providers/domains/storage/registry';
import type { StorageProvider } from '../providers/domains/storage/storage-provider';
import { photosOnCar } from '../transfers/accept-records';

export const handedOver = sql`photo_hand_overs h
  join vehicle_transfers t on t.id = h.transfer_id
  join photo_refs r on r.id = h.ref_id
  join photos p on p.id = r.photo_id
  join user_providers up on up.id = r.provider_id`;

export const stillValid = sql`t.status = 'accepted' and t.copy_photos and t.to_user_id = p.user_id
  and up.user_id = t.from_user_id and p.id in (${photosOnCar(sql`t.vehicle_id`)})`;

export const copiedToOwner = (status: SQL) =>
  sql`exists (select 1 from photo_refs o join user_providers ou on ou.id = o.provider_id
    where o.photo_id = r.photo_id and ou.user_id = p.user_id${status})`;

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
  photoUserId: string
): Promise<StorageProvider> {
  try {
    return await storageProviderRegistry.getProvider(ref.providerId, photoUserId);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    const owner = await handOverSourceOwner(ref.id, photoUserId);
    if (!owner) throw error;
    return storageProviderRegistry.getProvider(ref.providerId, owner);
  }
}
