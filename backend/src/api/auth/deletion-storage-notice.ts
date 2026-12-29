import { createId } from '@paralleldrive/cuid2';
import { eq, type SQL, sql } from 'drizzle-orm';
import { insertSelect } from '../../db/dialect';
import { deletionStorageNotices, photoRefs, photos, userProviders } from '../../db/schema';
import { droppable, onOthersRecordAtItsStorage, photoEntityOwner } from './deletion-photo-sql';

export function storageNoticesInsert(
  leaverId: string,
  dueAtSecond: number,
  now: Date,
  onlyIf: SQL = sql`true`
): SQL {
  const dropping = sql`select ${photoEntityOwner()} as owner, ${photoRefs.photoId} as photo_id from ${photoRefs}
    inner join ${userProviders} on ${eq(userProviders.id, photoRefs.providerId)}
    inner join ${photos} on ${eq(photos.id, photoRefs.photoId)}
    where ${onOthersRecordAtItsStorage(leaverId)} and ${droppable()}`;
  const notice = insertSelect(
    deletionStorageNotices,
    {
      id: sql`${createId()} || held.owner`,
      recipientId: sql`held.owner`,
      leaverId,
      photoCount: sql`count(distinct held.photo_id)`,
      dueAt: new Date(dueAtSecond * 1000),
      isRead: false,
      createdAt: now,
    },
    sql`from (${dropping}) held where ${onlyIf} group by held.owner`
  );
  return sql`${notice} on conflict do nothing`;
}
