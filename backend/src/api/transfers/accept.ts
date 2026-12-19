import { createId } from '@paralleldrive/cuid2';
import { aliasedTable, and, eq, type SQL, sql } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { insertSelect, rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import {
  type LockTarget,
  lockAll,
  lockTargets,
  ownerCurrency,
  vehicleRow,
  writeUnderLocks,
} from '../../db/row-locks';
import {
  expenses,
  type PhotoRef,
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
import { MAX_RETRY_COUNT } from '../providers/sync-worker';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { type PendingPush, sharePush } from '../shares/notifications';
import {
  expenseSources,
  insuranceWrites,
  jsonRows,
  leavingRefs,
  parsedRows,
  photosLeaving,
  photosOnCar,
  photoWrites,
  planReminders,
  type ReminderPlan,
  refsOf,
  reminderReads,
  remindersOnCar,
  reminderWrites,
  sameReminders,
  storesPhotos,
} from './accept-records';
import { type HandOverRules, handOverRules } from './hand-over-rules';
import { stillHandingOver } from './hand-over-sql';
import { blockedAccount, currencyOf, liveTransfer } from './repository';

export interface AcceptedTransfer {
  transfer: VehicleTransfer;
  fromName: string | null;
  push: PendingPush | null;
  leftPhotos: PhotoRef[];
}

interface Clone {
  oldId: string;
  newId: string;
  name: string;
}

interface Move {
  transfer: VehicleTransfer;
  vehicleId: string;
  from: string;
  to: string;
  clones: Clone[];
  reminders: ReminderPlan;
  rules: HandOverRules;
  doomed: SQL | null;
  legsAt: Date;
  now: Date;
  noticeId: string;
}

const offer = (column: string) => sql.raw(`"vehicle_transfers"."${column}"`);
const truthy = (value: unknown) => value === true || Number(value) === 1;
const flag = (condition: SQL) => sql`case when ${condition} then 1 else 0 end`;
const NAME_LIMIT = 50;

interface NamedRole {
  id?: string;
  name: string;
  scope: string;
}

function freeName(name: string, taken: Set<string>): string {
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? '' : n === 2 ? ' (copy)' : ` (copy ${n - 1})`;
    const candidate = `${name.slice(0, NAME_LIMIT - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function cloneNames(sources: NamedRole[], library: NamedRole[]): Clone[] {
  const taken = new Map<string, Set<string>>();
  const namesIn = (scope: string) => {
    const names = taken.get(scope) ?? new Set<string>();
    taken.set(scope, names);
    return names;
  };
  for (const role of library) namesIn(role.scope).add(role.name.toLowerCase());
  const chosen = new Map<NamedRole, string>();
  for (const role of sources) {
    const names = namesIn(role.scope);
    if (names.has(role.name.toLowerCase())) continue;
    names.add(role.name.toLowerCase());
    chosen.set(role, role.name);
  }
  return sources.map((role) => {
    let name = chosen.get(role);
    if (name === undefined) {
      const names = namesIn(role.scope);
      name = freeName(role.name, names);
      names.add(name.toLowerCase());
    }
    return { oldId: role.id as string, newId: createId(), name };
  });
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
      hasPhotos: flag(sql`exists (${photosOnCar(car)})`),
      storesPhotos: flag(storesPhotos(to)),
      handingOver: flag(stillHandingOver(car, to, new Date(), MAX_RETRY_COUNT)),
      ...reminderReads(car, from),
      sourceRoles: sql`(select ${jsonRows({ id: sql`s.id`, name: sql`s.name`, scope: sql`s.scope` })} from roles s where s.id in ${ownerRoles(car, from, to)})`,
      library: sql`(select ${jsonRows({ name: sql`lib.name`, scope: sql`lib.scope` })} from roles lib where lib.built_in or lib.owner_user_id = ${to})`,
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
  if (row.transfer.copyPhotos && truthy(row.handingOver)) {
    throw new ConflictError(
      "This car's photos are still being copied from an earlier hand-over. Try again once that finishes."
    );
  }
  if (row.transfer.copyPhotos && truthy(row.hasPhotos) && !truthy(row.storesPhotos)) {
    throw new ConflictError(
      "This offer copies the car's photos. Connect photo storage in Settings first, then accept."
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
  const sources = expenseSources(m.reminders, t.copyInsuranceCosts);
  const detach = sql`((${split}) or ${sources.premium})`;
  const sharedLeg = sql`group_id in (select g.group_id from expenses g where g.vehicle_id = ${car} and g.group_id is not null)`;
  const cancelInvites = m.rules.pendingInvites === 'cancel';
  const writes: SQL[] = m.doomed
    ? [sql`delete from photos where id in (${m.doomed}) and ${gate}`]
    : [];

  for (const { oldId, newId, name } of m.clones) {
    writes.push(
      insertSelect(
        roles,
        {
          id: newId,
          scope: sql`r.scope`,
          key: null,
          name,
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
          m.clones.map(({ oldId, newId }) => sql`when ${oldId} then ${newId}`),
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
      where vehicle_id = ${car} and (shared_with_id is null or shared_with_id <> ${to})${cancelInvites ? sql` and status <> 'pending'` : sql``} and ${gate}`
  );
  if (cancelInvites) {
    writes.push(
      sql`delete from vehicle_shares where vehicle_id = ${car} and status = 'pending' and (shared_with_id is null or shared_with_id <> ${to}) and ${gate}`
    );
  }
  writes.push(...reminderWrites(m.reminders, m, gate));
  if (t.copyPhotos) {
    writes.push(...photoWrites({ ...m, transferId: t.id }, m.doomed, gate));
  }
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
    sql`update expenses set
      group_total = case when ${sharedLeg} then (select sum(l.expense_amount) from expenses l where l.group_id = "expenses"."group_id" and l.vehicle_id <> ${car}) else group_total end,
      updated_at = case when ${sharedLeg} then ${legsAt} else updated_at end,
      source_id = case when ${sources.strayed} then null else source_id end,
      source_type = case when ${sources.strayed} then null else source_type end
      where vehicle_id <> ${car} and (${sharedLeg} or (user_id = ${from} and ${sources.strayed})) and ${gate}`,
    sql`update expenses set user_id = ${to}, ${attributed}, client_id = null,
      source_id = ${sources.sourceId}, source_type = ${sources.sourceType},
      group_id = case when ${detach} then null else group_id end,
      group_total = case when ${detach} then null else group_total end,
      split_method = case when ${detach} then null else split_method end,
      updated_at = case when ${detach} then ${legsAt} else updated_at end
      where vehicle_id = ${car}${sources.kept} and ${gate}`,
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
    ),
    ...insuranceWrites(car, t.copyInsuranceCosts, gate)
  );
  return writes;
}

function sameRoles(m: Move): SQL {
  if (!m.transfer.copyRoles) return sql``;
  const current = ownerRoles(sql`${m.vehicleId}`, sql`${m.from}`, sql`${m.to}`);
  const unknown =
    m.clones.length === 0
      ? sql``
      : sql` and cr.id not in (${sql.join(
          m.clones.map(({ oldId }) => sql`${oldId}`),
          sql`, `
        )})`;
  return sql` and not exists (select 1 from roles cr where cr.id in ${current}${unknown})
    and (select count(*) from roles cn where cn.id in ${current}) = ${sql.raw(String(m.clones.length))}`;
}

function acceptOffer(m: Move): SQL {
  return sql`update vehicle_transfers set status = 'accepted', decided_at = ${timestamp(m.now)}
    where id = ${m.transfer.id} and to_user_id = ${m.to} and ${liveTransfer()}
    and not ${blockedAccount(offer('to_user_id'))}
    and ${ownerCurrency(offer('from_user_id'), DEFAULT_CURRENCY)} = ${ownerCurrency(offer('to_user_id'), DEFAULT_CURRENCY)}
    and exists (select 1 from vehicles av where av.id = ${m.vehicleId} and av.user_id = ${m.from} and av.archived_at is null)${
      m.transfer.copyPhotos
        ? sql` and (${storesPhotos(sql`${m.to}`)} or not exists (${photosOnCar(m.vehicleId)}))
          and not ${stillHandingOver(m.vehicleId, sql`${m.to}`, m.now, MAX_RETRY_COUNT)}`
        : sql``
    }${sameRoles(m)}${sameReminders(m.reminders, m.vehicleId, m.from)}`;
}

function moveCar(m: Move, gate: SQL): SQL {
  return sql`update vehicles set user_id = ${m.to}, updated_at = ${timestamp(m.now)}
    where id = ${m.vehicleId} and user_id = ${m.from} and ${gate}`;
}

const CHANGED = 'This offer changed in the meantime. Reload and try again.';

function rowsReadByMove(
  m: Pick<Move, 'vehicleId' | 'from' | 'to'> & { transfer: Pick<VehicleTransfer, 'id'> }
): SQL[] {
  const { vehicleId: car, from, to } = m;
  return [
    sql`select 1 from vehicle_transfers where id = ${m.transfer.id}`,
    vehicleRow(car),
    sql`select 1 from vehicle_shares where vehicle_id = ${car}`,
    sql`select 1 from roles where id in ${ownerRoles(sql`${car}`, sql`${from}`, sql`${to}`)}`,
    sql`select 1 from role_assignments where scope_id = ${car}`,
    sql`select 1 from permission_overrides where scope = 'vehicle' and scope_id = ${car}`,
    sql`select 1 from reminders where id in ${remindersOnCar(sql`${car}`, sql`${from}`)}`,
    sql`select 1 from reminder_vehicles where reminder_id in ${remindersOnCar(sql`${car}`, sql`${from}`)}`,
  ];
}

function moveLocks(
  m: Pick<Move, 'vehicleId' | 'from' | 'to'> & { transfer: Pick<VehicleTransfer, 'id'> }
): LockTarget[] {
  return [
    ...lockTargets('key share', [
      sql`select 1 from user_preferences where user_id in (${m.from}, ${m.to})`,
    ]),
    ...lockTargets('no key update', rowsReadByMove(m)),
  ];
}

export function lockForMove(
  tx: AsyncHandle,
  m: Pick<Move, 'vehicleId' | 'from' | 'to'> & { transfer: Pick<VehicleTransfer, 'id'> }
): Promise<void> {
  return lockAll(tx, moveLocks(m));
}

async function runMove(db: AsyncHandle, m: Move): Promise<PhotoRef[]> {
  const refs = m.doomed ? leavingRefs(m.doomed) : sql`null`;
  if (ACTIVE_DIALECT === 'pg') {
    const moved = sql`exists (select 1 from moved)`;
    const ctes = gatedWrites(m, moved).map(
      (write, i) => sql`${sql.identifier(`w${i}`)} as (${write} returning 1)`
    );
    const [row] = await writeUnderLocks<{ moved: unknown; refs: unknown }>(
      db,
      moveLocks(m),
      sql`with acc as (${acceptOffer(m)} returning id), moved as (${moveCar(m, sql`exists (select 1 from acc)`)} returning id), ${sql.join(ctes, sql`, `)} select count(*) as moved, ${refs} as refs from moved`
    );
    if (Number(row?.moved) !== 1) throw new ConflictError(CHANGED);
    return refsOf(row?.refs);
  }
  return db.transaction(async (tx) => {
    const accepted = await rawAll(tx, sql`${acceptOffer(m)} returning id`);
    if (accepted.length !== 1) throw new ConflictError(CHANGED);
    const moved = await rawAll(tx, sql`${moveCar(m, sql`1 = 1`)} returning id`);
    if (moved.length !== 1) throw new ConflictError(CHANGED);
    const [leaving] = m.doomed
      ? await rawAll<{ refs: unknown }>(tx, sql`select ${refs} as refs`)
      : [];
    for (const write of gatedWrites(m, sql`1 = 1`)) await rawAll(tx, write);
    return refsOf(leaving?.refs);
  });
}

export interface AcceptancePlan {
  move: Move;
  fromName: string | null;
}

export async function planAcceptance(
  db: AsyncHandle,
  transferId: string,
  userId: string,
  rules: HandOverRules = handOverRules()
): Promise<AcceptancePlan> {
  const row = await loadAcceptance(db, transferId, userId);
  refuseUnlessMovable(row);
  const { transfer } = row;
  const car = row.vehicle.id;
  return {
    fromName: row.fromName,
    move: {
      transfer,
      vehicleId: car,
      from: transfer.fromUserId as string,
      to: userId,
      clones: transfer.copyRoles
        ? cloneNames(parsedRows<NamedRole>(row.sourceRoles), parsedRows<NamedRole>(row.library))
        : [],
      reminders: planReminders(row.reminderRows, car, transfer.reminders),
      rules,
      doomed: photosLeaving(car, transfer, rules),
      legsAt: nextUpdatedAt([
        row.latestLeg == null
          ? null
          : (expenses.updatedAt.mapFromDriverValue(row.latestLeg as never) as Date),
      ]),
      now: new Date(),
      noticeId: createId(),
    },
  };
}

export async function completeAcceptance(
  db: AsyncHandle,
  plan: AcceptancePlan,
  personName: string
): Promise<AcceptedTransfer> {
  const { move } = plan;
  const leftPhotos = await runMove(db, move);
  return {
    transfer: { ...move.transfer, status: 'accepted', decidedAt: move.now },
    fromName: plan.fromName,
    leftPhotos,
    push: sharePush(
      {
        id: move.noticeId,
        userId: move.from,
        kind: 'transfer_accepted',
        vehicleId: move.vehicleId,
        vehicleName: move.transfer.vehicleName,
        level: null,
      },
      personName
    ),
  };
}

export async function acceptTransfer(
  db: AsyncHandle,
  transferId: string,
  userId: string,
  personName: string
): Promise<AcceptedTransfer> {
  return completeAcceptance(db, await planAcceptance(db, transferId, userId), personName);
}
