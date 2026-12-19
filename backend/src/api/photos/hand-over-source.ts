import { type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import { type PhotoRef, photoHandOvers } from '../../db/schema';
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

export const HAND_OVER_PATIENCE_MS = 7 * 24 * 60 * 60 * 1000;

export async function copyingFromProvider(
  providerId: string,
  now: Date,
  maxRetries: number
): Promise<boolean> {
  const since = new Date(now.getTime() - HAND_OVER_PATIENCE_MS);
  const [row] = await rawAll<{ id: string }>(
    appContext().asyncDb,
    sql`select h.ref_id as id from ${handedOver}
      where r.provider_id = ${providerId} and ${stillValid}
        and h.created_at > ${sql.param(since, photoHandOvers.createdAt)}
        and exists (select 1 from user_providers rs where rs.user_id = p.user_id
          and rs.domain = 'storage' and rs.status <> 'disabled')
        and not exists (select 1 from photo_refs o join user_providers ou on ou.id = o.provider_id
          where o.photo_id = r.photo_id and ou.user_id = p.user_id
            and o.status = 'failed' and o.retry_count >= ${maxRetries})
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
