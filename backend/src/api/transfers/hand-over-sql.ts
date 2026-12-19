import { type SQL, sql } from 'drizzle-orm';
import { photoHandOvers } from '../../db/schema';
import { photosOnCar } from './accept-records';

export const HAND_OVER_PATIENCE_MS = 7 * 24 * 60 * 60 * 1000;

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

export function canStillFinish(now: Date, maxRetries: number): SQL {
  const since = new Date(now.getTime() - HAND_OVER_PATIENCE_MS);
  return sql`h.created_at > ${sql.param(since, photoHandOvers.createdAt)}
    and exists (select 1 from user_providers rs where rs.user_id = p.user_id
      and rs.domain = 'storage' and rs.status <> 'disabled')
    and not ${copiedToOwner(sql` and o.status = 'failed' and o.retry_count >= ${maxRetries}`)}`;
}

export function stillHandingOver(car: SQL | string, to: SQL, now: Date, maxRetries: number): SQL {
  return sql`exists (select 1 from ${handedOver}
    where r.photo_id in (${photosOnCar(car)}) and up.user_id <> ${to}
      and ${stillValid} and ${canStillFinish(now, maxRetries)})`;
}
