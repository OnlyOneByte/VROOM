import { createId } from '@paralleldrive/cuid2';
import { aliasedTable, and, eq, type SQL, sql } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { insertSelect, rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import {
  expenses,
  roleAssignments,
  rolePermissions,
  roles,
  shareNotifications,
  users,
  type VehicleTransfer,
  vehicleShares,
  vehicles,
  vehicleTransfers,
} from '../../db/schema';
import { ConflictError, NotFoundError, ValidationError } from '../../errors';
import { shareRoleId } from '../../permissions/grants';
import { nextUpdatedAt } from '../expenses/updated-at';
import { type PendingPush, sharePush } from '../shares/notifications';
import { blockedAccount, currencyOf, liveTransfer } from './repository';

export interface AcceptedTransfer {
  transfer: VehicleTransfer;
  push: PendingPush | null;
}

interface Move {
  transfer: VehicleTransfer;
  vehicleId: string;
  from: string;
  to: string;
  clones: [string, string][];
  legsAt: Date;
  now: Date;
  noticeId: string;
}

const offer = (column: string) => sql.raw(`"vehicle_transfers"."${column}"`);
const truthy = (value: unknown) => value === true || Number(value) === 1;
const flag = (condition: SQL) => sql`case when ${condition} then 1 else 0 end`;
const ids = (value: unknown) => (typeof value === 'string' && value ? value.split(',') : []);

function listOf(value: SQL): SQL {
  return ACTIVE_DIALECT === 'pg'
    ? sql`string_agg(${value}, ',')`
    : sql`group_concat(${value}, ',')`;
}

function notMovableYet(car: SQL | string): SQL {
  return sql`(exists (select 1 from insurance_term_vehicles itv where itv.vehicle_id = ${car})
    or exists (select 1 from insurance_coverages icov where icov.vehicle_id = ${car})
    or exists (select 1 from insurance_claims ic where ic.vehicle_id = ${car})
    or exists (select 1 from reminder_vehicles rv where rv.vehicle_id = ${car})
    or exists (select 1 from expenses ie where ie.vehicle_id = ${car} and ie.source_type = 'insurance_term')
    or exists (select 1 from photos p where (p.entity_type = 'vehicle' and p.entity_id = ${car})
      or (p.entity_type = 'expense' and p.entity_id in (select pe.id from expenses pe where pe.vehicle_id = ${car}))
      or (p.entity_type = 'odometer_entry' and p.entity_id in (select po.id from odometer_entries po where po.vehicle_id = ${car}))))`;
}

function ownerRoles(car: SQL, from: SQL, to: SQL): SQL {
  return sql`(select r.id from roles r where r.owner_user_id = ${from} and not r.built_in and r.id in (select ra.role_id from role_assignments ra where ra.scope_id = ${car} and ra.user_id <> ${to}))`;
}

async function loadAcceptance(db: AsyncHandle, transferId: string, userId: string) {
  const fromUser = aliasedTable(users, 'from_user');
  const [car, from, to] = [offer('vehicle_id'), offer('from_user_id'), offer('to_user_id')];
  const [row] = await db
    .select({
      transfer: vehicleTransfers,
      vehicle: {
        id: vehicles.id,
        nickname: vehicles.nickname,
        year: vehicles.year,
        make: vehicles.make,
        model: vehicles.model,
        archivedAt: vehicles.archivedAt,
      },
      fromName: fromUser.displayName,
      open: flag(liveTransfer() ?? sql`1 = 0`),
      blocked: flag(blockedAccount(to)),
      currency: currencyOf(to),
      ownerCurrency: currencyOf(from),
      plateTaken: flag(
        sql`exists (select 1 from vehicles other where other.user_id = ${to} and other.license_plate = "vehicles"."license_plate" and other.id <> "vehicles"."id")`
      ),
      notYet: flag(notMovableYet(car)),
      roleIds: sql`(select ${listOf(sql`d.id`)} from ${ownerRoles(car, from, to)} d)`,
      latestLeg: sql`(select max(l.updated_at) from expenses l where l.group_id in (select g.group_id from expenses g where g.vehicle_id = ${car} and g.group_id is not null))`,
    })
    .from(vehicleTransfers)
    .innerJoin(vehicles, eq(vehicles.id, vehicleTransfers.vehicleId))
    .leftJoin(fromUser, eq(fromUser.id, vehicleTransfers.fromUserId))
    .where(and(eq(vehicleTransfers.id, transferId), eq(vehicleTransfers.toUserId, userId)));
  return row;
}

type Loaded = NonNullable<Awaited<ReturnType<typeof loadAcceptance>>>;

function refuseUnlessMovable(row: Loaded | undefined): asserts row is Loaded {
  if (!row || !truthy(row.open) || !row.transfer.fromUserId) throw new NotFoundError('Transfer');
  if (truthy(row.blocked)) throw new ValidationError("You can't take over a car right now");
  if (row.currency !== row.ownerCurrency) {
    throw new ValidationError(
      `You use ${row.currency} and ${row.fromName ?? 'the owner'} uses ${row.ownerCurrency}. One of you needs to change currency first.`
    );
  }
  if (truthy(row.plateTaken)) {
    throw new ConflictError('You already have a car with this license plate');
  }
  if (row.vehicle.archivedAt) {
    throw new ConflictError('This car is archived. Ask the owner to restore it first.');
  }
  if (truthy(row.notYet)) {
    throw new ConflictError(
      "This car has insurance, reminders or photos, and those can't be handed over yet"
    );
  }
}

function timestamp(value: Date): SQL {
  return sql`${sql.param(value, vehicles.updatedAt)}`;
}

function gatedWrites(m: Move, gate: SQL): SQL[] {
  const { vehicleId: car, from, to } = m;
  const t = m.transfer;
  const now = timestamp(m.now);
  const custom = ownerRoles(sql`${car}`, sql`${from}`, sql`${to}`);
  const split = sql`"expenses"."group_id" is not null and exists (select 1 from expenses o where o.group_id = "expenses"."group_id" and o.vehicle_id <> ${car})`;
  const legsAt = timestamp(m.legsAt);
  const attributed = sql`created_by = coalesce(created_by, ${from})`;
  const writes: SQL[] = [];

  for (const [oldId, newId] of m.clones) {
    writes.push(
      insertSelect(
        roles,
        {
          id: newId,
          scope: sql`r.scope`,
          key: null,
          name: sql`r.name || case when exists (select 1 from roles taken where lower(taken.name) = lower(r.name) and (taken.built_in or taken.owner_user_id = ${to})) then ' (copy)' else '' end`,
          color: sql`r.color`,
          builtIn: false,
          ownerUserId: to,
          createdAt: m.now,
          updatedAt: m.now,
        },
        sql`from roles r where r.id = ${oldId} and ${gate}`
      ),
      insertSelect(
        rolePermissions,
        { roleId: newId, permission: sql`rp.permission` },
        sql`from role_permissions rp where rp.role_id = ${oldId} and ${gate}`
      )
    );
  }
  const dropped = t.copyRoles ? sql`` : sql` or role_id in ${custom}`;
  const repoint =
    m.clones.length === 0
      ? sql``
      : sql`, role_id = case role_id ${sql.join(
          m.clones.map(([oldId, newId]) => sql`when ${oldId} then ${newId}`),
          sql` `
        )} else role_id end`;
  writes.push(
    sql`delete from role_assignments where scope_id = ${car} and (user_id = ${to}${dropped}) and ${gate}`,
    sql`update role_assignments set granted_by = case when granted_by = ${from} then ${to} else granted_by end${repoint}
      where scope_id = ${car} and user_id <> ${to}${t.copyRoles ? sql`` : sql` and role_id not in ${custom}`} and ${gate}`,
    sql`delete from permission_overrides where scope = 'vehicle' and scope_id = ${car} and user_id = ${to} and ${gate}`,
    sql`update permission_overrides set set_by = ${to} where scope = 'vehicle' and scope_id = ${car} and set_by = ${from} and user_id <> ${to} and ${gate}`,
    sql`delete from vehicle_shares where vehicle_id = ${car} and shared_with_id = ${to} and ${gate}`,
    sql`update vehicle_shares set owner_id = ${to}, financials_shown_by = case when financials_shown_by = ${from} then ${to} else financials_shown_by end
      where vehicle_id = ${car} and (shared_with_id is null or shared_with_id <> ${to}) and ${gate}`
  );
  if (t.oldOwnerStays) {
    writes.push(
      insertSelect(
        vehicleShares,
        {
          vehicleId: car,
          ownerId: to,
          sharedWithId: from,
          level: 'co_owner',
          status: 'accepted',
          createdAt: m.now,
          updatedAt: m.now,
        },
        sql`where ${gate}`
      ),
      insertSelect(
        roleAssignments,
        {
          userId: from,
          roleId: shareRoleId('co_owner'),
          scopeId: car,
          grantedBy: to,
          createdAt: m.now,
        },
        sql`where ${gate}`
      )
    );
  }
  writes.push(
    sql`update expenses set group_total = (select sum(l.expense_amount) from expenses l where l.group_id = "expenses"."group_id" and l.vehicle_id <> ${car}), updated_at = ${legsAt}
      where vehicle_id <> ${car} and group_id in (select g.group_id from expenses g where g.vehicle_id = ${car} and g.group_id is not null) and ${gate}`,
    sql`update expenses set user_id = ${to}, ${attributed}, client_id = null,
      group_id = case when ${split} then null else group_id end,
      group_total = case when ${split} then null else group_total end,
      split_method = case when ${split} then null else split_method end,
      updated_at = case when ${split} then ${legsAt} else updated_at end
      where vehicle_id = ${car} and ${gate}`,
    sql`update odometer_entries set user_id = ${to}, ${attributed}, client_id = null where vehicle_id = ${car} and ${gate}`,
    sql`update trips set user_id = ${to}, ${attributed} where vehicle_id = ${car} and ${gate}`,
    sql`update trip_drafts set user_id = ${to}, ${attributed} where vehicle_id = ${car} and ${gate}`,
    sql`update trip_checkins set user_id = ${to}, ${attributed} where vehicle_id = ${car} and ${gate}`,
    sql`update driver_backfills set ${attributed} where vehicle_id = ${car} and ${gate}`,
    sql`update vehicle_drivers set ${attributed}${
      t.oldOwnerStays
        ? sql``
        : sql`, archived_at = case when user_id = ${from} then coalesce(archived_at, ${now}) else archived_at end`
    } where vehicle_id = ${car} and ${gate}`,
    insertSelect(
      shareNotifications,
      {
        id: m.noticeId,
        userId: from,
        vehicleId: car,
        kind: 'transfer_accepted',
        vehicleName: t.vehicleName,
        personId: to,
      },
      sql`where ${gate}`
    )
  );
  return writes;
}

function acceptOffer(m: Move): SQL {
  return sql`update vehicle_transfers set status = 'accepted', decided_at = ${timestamp(m.now)}
    where id = ${m.transfer.id} and to_user_id = ${m.to} and ${liveTransfer()}
    and not ${blockedAccount(offer('to_user_id'))}
    and ${currencyOf(offer('from_user_id'))} = ${currencyOf(offer('to_user_id'))}
    and not ${notMovableYet(m.vehicleId)}
    and exists (select 1 from vehicles av where av.id = ${m.vehicleId} and av.archived_at is null)`;
}

function moveCar(m: Move, gate: SQL): SQL {
  return sql`update vehicles set user_id = ${m.to}, updated_at = ${timestamp(m.now)}
    where id = ${m.vehicleId} and user_id = ${m.from} and ${gate}`;
}

const CHANGED = 'This offer changed in the meantime. Reload and try again.';

async function runMove(db: AsyncHandle, m: Move): Promise<void> {
  if (ACTIVE_DIALECT === 'pg') {
    const moved = sql`exists (select 1 from moved)`;
    const ctes = gatedWrites(m, moved).map(
      (write, i) => sql`${sql.identifier(`w${i}`)} as (${write} returning 1)`
    );
    const [row] = await rawAll<{ moved: unknown }>(
      db,
      sql`with acc as (${acceptOffer(m)} returning id), moved as (${moveCar(m, sql`exists (select 1 from acc)`)} returning id), ${sql.join(ctes, sql`, `)} select count(*) as moved from moved`
    );
    if (Number(row?.moved) !== 1) throw new ConflictError(CHANGED);
    return;
  }
  await db.transaction(async (tx) => {
    const accepted = await rawAll(tx, sql`${acceptOffer(m)} returning id`);
    if (accepted.length !== 1) throw new ConflictError(CHANGED);
    const moved = await rawAll(tx, sql`${moveCar(m, sql`1 = 1`)} returning id`);
    if (moved.length !== 1) throw new ConflictError(CHANGED);
    for (const write of gatedWrites(m, sql`1 = 1`)) await rawAll(tx, write);
  });
}

export async function acceptTransfer(
  db: AsyncHandle,
  transferId: string,
  userId: string,
  personName: string
): Promise<AcceptedTransfer> {
  const row = await loadAcceptance(db, transferId, userId);
  refuseUnlessMovable(row);
  const { transfer } = row;
  const from = transfer.fromUserId as string;
  const now = new Date();
  const move: Move = {
    transfer,
    vehicleId: row.vehicle.id,
    from,
    to: userId,
    clones: transfer.copyRoles ? ids(row.roleIds).map((id) => [id, createId()]) : [],
    legsAt: nextUpdatedAt([
      row.latestLeg == null
        ? null
        : (expenses.updatedAt.mapFromDriverValue(row.latestLeg as never) as Date),
    ]),
    now,
    noticeId: createId(),
  };
  await runMove(db, move);
  const accepted: VehicleTransfer = {
    ...transfer,
    status: 'accepted',
    decidedAt: now,
  };
  return {
    transfer: accepted,
    push: sharePush(
      {
        id: move.noticeId,
        userId: from,
        kind: 'transfer_accepted',
        vehicleId: move.vehicleId,
        vehicleName: transfer.vehicleName,
        level: null,
      },
      personName
    ),
  };
}
