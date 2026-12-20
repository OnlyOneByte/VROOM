import { and, eq, getTableColumns, type SQL, sql } from 'drizzle-orm';
import {
  aliasedColumns,
  decodeAliased,
  insertSelectFields,
  jsonAggregate,
  rawAll,
  rawJsonValue,
} from '../../db/dialect';
import type { AppDb } from '../../db/handle';
import type { NewReminderNotification, ReminderNotification } from '../../db/schema';
import { reminderNotifications, reminders } from '../../db/schema';

export interface PeriodClaim {
  id: string;
  ownerId: string;
  due: Date;
  nextDueDate: Date;
  active: boolean;
  now: Date;
}

export async function claimAndNotify(
  db: AppDb,
  claim: PeriodClaim,
  owner: NewReminderNotification[],
  members: NewReminderNotification[]
): Promise<{ created: ReminderNotification[]; memberIds: string[] } | null> {
  const claimed = sql.identifier('claimed');
  const update = db
    .update(reminders)
    .set({
      nextDueDate: claim.nextDueDate,
      lastTriggeredAt: claim.now,
      updatedAt: new Date(),
      ...(claim.active ? {} : { isActive: false }),
    })
    .where(
      and(
        eq(reminders.id, claim.id),
        eq(reminders.userId, claim.ownerId),
        eq(reminders.nextDueDate, claim.due),
        eq(reminders.isActive, true)
      )
    )
    .returning({ id: reminders.id })
    .getSQL();
  const columns = sql.join(
    Object.values(getTableColumns(reminderNotifications)).map((c) => sql.identifier(c.name)),
    sql`, `
  );
  const rowsOf = (list: NewReminderNotification[]) =>
    sql.join(
      list.map(
        (row) =>
          sql`select ${sql.join(Object.values(insertSelectFields(reminderNotifications, row)), sql`, `)} from ${claimed}`
      ),
      sql` union all `
    );
  const insert = (list: NewReminderNotification[], returning: SQL) =>
    sql`insert into ${reminderNotifications} (${columns}) ${rowsOf(list)} on conflict do nothing returning ${returning}`;
  const own = sql`, own as (${insert(owner, aliasedColumns(reminderNotifications, 'n'))})`;
  const shared =
    members.length > 0
      ? sql`, shared as (${insert(members, sql`${reminderNotifications.userId}`)})`
      : sql``;
  const memberIds =
    members.length > 0 ? sql`(select ${jsonAggregate(sql`user_id`)} from shared)` : sql`'[]'`;
  const rows = await rawAll<Record<string, unknown>>(
    db,
    sql`with ${claimed} as (${update})${own}${shared} select case when exists (select 1 from ${claimed}) then 1 else 0 end as claimed_row, ${memberIds} as member_ids, own.* from (select 1 as one) base left join own on true`
  );
  if (Number(rows[0]?.claimed_row) !== 1) return null;
  const created = rows
    .filter((row) => row.n0 != null)
    .map((row) => decodeAliased<ReminderNotification>(reminderNotifications, row, 'n'));
  return { created, memberIds: rawJsonValue<string[]>(rows[0]?.member_ids) ?? [] };
}
