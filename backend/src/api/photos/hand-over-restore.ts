import { sql } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { insertSelect, rawAll } from '../../db/dialect';
import { photoHandOvers, photoRefs } from '../../db/schema';
import { handedOver, stillValid } from '../transfers/hand-over-sql';

interface CarLink {
  id: string;
  vehicle_id: string;
}

interface LiveHandOver {
  ref_id: string;
  photo_id: string;
  provider_id: string;
  storage_ref: string;
  transfer_id: string;
}

export interface HeldHandOvers {
  links: CarLink[];
  handOvers: LiveHandOver[];
}

export async function holdHandOvers(tx: AsyncHandle, userId: string): Promise<HeldHandOvers> {
  const links = await rawAll<CarLink>(
    tx,
    sql`select t.id, t.vehicle_id from vehicle_transfers t
      join vehicles v on v.id = t.vehicle_id where v.user_id = ${userId}`
  );
  const handOvers = await rawAll<LiveHandOver>(
    tx,
    sql`select r.id as ref_id, r.photo_id, r.provider_id, r.storage_ref, h.transfer_id
      from ${handedOver} where p.user_id = ${userId} and ${stillValid}`
  );
  return { links, handOvers };
}

export async function putBackHandOvers(
  tx: AsyncHandle,
  userId: string,
  held: HeldHandOvers
): Promise<void> {
  for (const link of held.links) {
    await rawAll(
      tx,
      sql`update vehicle_transfers set vehicle_id = ${link.vehicle_id}
        where id = ${link.id} and vehicle_id is null
          and exists (select 1 from vehicles v where v.id = ${link.vehicle_id} and v.user_id = ${userId})`
    );
  }
  for (const row of held.handOvers) {
    await rawAll(
      tx,
      insertSelect(
        photoRefs,
        {
          id: row.ref_id,
          photoId: row.photo_id,
          providerId: row.provider_id,
          storageRef: row.storage_ref,
          status: 'active',
        },
        sql`where exists (select 1 from photos p where p.id = ${row.photo_id} and p.user_id = ${userId})
          and not exists (select 1 from photo_refs r where r.id = ${row.ref_id}
            or (r.photo_id = ${row.photo_id} and r.provider_id = ${row.provider_id}))`
      )
    );
    await rawAll(
      tx,
      insertSelect(
        photoHandOvers,
        { refId: row.ref_id, transferId: row.transfer_id },
        sql`where exists (select 1 from photo_refs r where r.id = ${row.ref_id}
            and r.photo_id = ${row.photo_id} and r.provider_id = ${row.provider_id})
          and not exists (select 1 from photo_hand_overs h where h.ref_id = ${row.ref_id})`
      )
    );
  }
}
