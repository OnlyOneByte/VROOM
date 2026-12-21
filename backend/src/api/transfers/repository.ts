import { createId } from '@paralleldrive/cuid2';
import {
  aliasedTable,
  and,
  desc,
  eq,
  getTableColumns,
  gt,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import { decodeAliased, insertSelect, rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import {
  photoHandOvers,
  roleAssignments,
  shareNotifications,
  userPreferences,
  users,
  type Vehicle,
  type VehicleTransfer,
  vehicleShares,
  vehicles,
  vehicleTransfers,
} from '../../db/schema';
import type { TRANSFER_REMINDER_MODES } from '../../db/types';
import { builtInRoleId } from '../../permissions/grants';
import { DEMO_ROLE_KEY } from '../../permissions/roles';
import { DEMO_USER_ID } from '../auth/demo-account';
import { MAX_RETRY_COUNT } from '../providers/sync-worker';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { type PendingPush, type ShareNotificationKind, sharePush } from '../shares/notifications';
import { canStillFinish, handedOver, stillValid } from './hand-over-sql';

export interface TransferChoices {
  oldOwnerStays: boolean;
  copyRoles: boolean;
  reminders: (typeof TRANSFER_REMINDER_MODES)[number];
  copyInsuranceCosts: boolean;
  copyPhotos: boolean;
}

export interface TransferTarget {
  name: string;
  member: boolean;
  blocked: boolean;
  currency: string;
  ownerCurrency: string;
  plateTaken: boolean;
  pendingId: string | null;
  pendingClosed: boolean;
}

export interface TransferView extends TransferChoices {
  id: string;
  vehicleId: string;
  vehicleName: string;
  direction: 'incoming' | 'outgoing';
  personName: string | null;
  toUserId?: string;
  expiresAt: Date;
  createdAt: Date | null;
  pendingInvites?: number;
}

type Party = 'fromUserId' | 'toUserId';

interface Notice {
  kind: ShareNotificationKind;
  to: Party;
  person: Party;
  personName: string;
}

export interface NoticedTransfer {
  transfer: VehicleTransfer;
  push: PendingPush | null;
}

const truthy = (value: unknown) => value === true || Number(value) === 1;

export function vehicleLabel(vehicle: Pick<Vehicle, 'nickname' | 'year' | 'make' | 'model'>) {
  return vehicle.nickname ?? `${vehicle.year} ${vehicle.make} ${vehicle.model}`;
}

export function currencyOf(userId: SQL | string): SQL {
  return sql`coalesce((select ${userPreferences.currencyUnit} from ${userPreferences} where ${userPreferences.userId} = ${userId}), ${DEFAULT_CURRENCY})`;
}

export function blockedAccount(userId: SQL | string): SQL {
  return sql`(${userId} = ${DEMO_USER_ID} or exists (select 1 from ${users} where ${users.id} = ${userId} and (${users.disabledAt} is not null or ${users.pendingApprovalAt} is not null)) or exists (select 1 from ${roleAssignments} where ${roleAssignments.userId} = ${userId} and ${roleAssignments.scopeId} is null and ${roleAssignments.roleId} = ${builtInRoleId(DEMO_ROLE_KEY)}))`;
}

const partiesStillHold = sql.raw(
  `exists (select 1 from vehicle_shares s where s.vehicle_id = "vehicle_transfers"."vehicle_id" and s.shared_with_id = "vehicle_transfers"."to_user_id" and s.status = 'accepted' and coalesce(s.created_at <= "vehicle_transfers"."created_at", true)) and exists (select 1 from vehicles v where v.id = "vehicle_transfers"."vehicle_id" and v.user_id = "vehicle_transfers"."from_user_id")`
);

export function liveTransfer(): SQL | undefined {
  return and(
    eq(vehicleTransfers.status, 'pending'),
    gt(vehicleTransfers.expiresAt, new Date()),
    partiesStillHold
  );
}

export async function transferTarget(
  db: AppHandle,
  vehicle: Pick<Vehicle, 'id' | 'userId' | 'licensePlate'>,
  toUserId: string
): Promise<TransferTarget | null> {
  const member = sql`exists (select 1 from ${vehicleShares} where ${vehicleShares.vehicleId} = ${vehicle.id} and ${vehicleShares.sharedWithId} = ${toUserId} and ${vehicleShares.status} = 'accepted')`;
  const plate = vehicle.licensePlate
    ? sql`exists (select 1 from ${vehicles} where ${vehicles.userId} = ${toUserId} and ${vehicles.licensePlate} = ${vehicle.licensePlate})`
    : sql`1 = 0`;
  const pending = (column: SQL) =>
    sql`(select ${column} from ${vehicleTransfers} where ${vehicleTransfers.vehicleId} = ${vehicle.id} and ${vehicleTransfers.status} = 'pending')`;
  const [row] = await db
    .select({
      name: users.displayName,
      disabled: blockedAccount(toUserId),
      member,
      currency: currencyOf(toUserId),
      ownerCurrency: currencyOf(vehicle.userId),
      plate,
      pendingId: pending(sql`${vehicleTransfers.id}`),
      pendingExpires: pending(sql`${vehicleTransfers.expiresAt}`),
      pendingLapsed: pending(sql`case when ${partiesStillHold} then 0 else 1 end`),
    })
    .from(users)
    .where(eq(users.id, toUserId));
  if (!row) return null;
  const expires = row.pendingExpires === null ? null : Number(row.pendingExpires);
  return {
    name: row.name,
    member: truthy(row.member),
    blocked: truthy(row.disabled),
    currency: String(row.currency),
    ownerCurrency: String(row.ownerCurrency),
    plateTaken: truthy(row.plate),
    pendingId: (row.pendingId as string | null) ?? null,
    pendingClosed: (expires !== null && expires * 1000 <= Date.now()) || truthy(row.pendingLapsed),
  };
}

type TransferWrite = (db: AppHandle) => PromiseLike<VehicleTransfer[]> & SQLWrapper;

function partyColumn(party: Party): SQL {
  return sql`t.${sql.identifier(vehicleTransfers[party].name)}`;
}

async function writeWithNotice(
  db: AppHandle,
  write: TransferWrite,
  notice: Notice
): Promise<NoticedTransfer | null> {
  const noticeId = createId();
  const push = (transfer: VehicleTransfer): PendingPush | null => {
    const userId = transfer[notice.to];
    if (!userId || !transfer.vehicleId) return null;
    return sharePush(
      {
        id: noticeId,
        userId,
        kind: notice.kind,
        vehicleId: transfer.vehicleId,
        vehicleName: transfer.vehicleName,
        level: null,
      },
      notice.personName
    );
  };
  if (dbCapabilities().oneStatement) {
    const columns = Object.values(getTableColumns(vehicleTransfers)).map(
      (column, i) => sql`t.${sql.identifier(column.name)} as ${sql.raw(`t${i}`)}`
    );
    const insertNotice = insertSelect(
      shareNotifications,
      {
        id: noticeId,
        userId: partyColumn(notice.to),
        vehicleId: sql`t.vehicle_id`,
        kind: notice.kind,
        vehicleName: sql`t.vehicle_name`,
        personId: partyColumn(notice.person),
      },
      sql`from t where t.vehicle_id is not null and ${partyColumn(notice.to)} is not null`
    );
    const rows = await rawAll<Record<string, unknown>>(
      db,
      sql`with t as (${write(db).getSQL()}), n as (${insertNotice} returning 1) select ${sql.join(columns, sql`, `)} from t`
    );
    const transfer = rows[0]
      ? decodeAliased<VehicleTransfer>(vehicleTransfers, rows[0], 't')
      : null;
    return transfer ? { transfer, push: push(transfer) } : null;
  }
  return db.transaction(async (tx) => {
    const [transfer] = await write(tx);
    if (!transfer) return null;
    const userId = transfer[notice.to];
    if (userId && transfer.vehicleId) {
      await tx.insert(shareNotifications).values({
        id: noticeId,
        userId,
        vehicleId: transfer.vehicleId,
        kind: notice.kind,
        vehicleName: transfer.vehicleName,
        personId: transfer[notice.person],
      });
    }
    return { transfer, push: push(transfer) };
  });
}

export function createTransfer(
  db: AppHandle,
  values: TransferChoices & {
    vehicleId: string;
    vehicleName: string;
    fromUserId: string;
    toUserId: string;
    expiresAt: Date;
  },
  personName: string
): Promise<NoticedTransfer | null> {
  return writeWithNotice(db, (h) => h.insert(vehicleTransfers).values(values).returning(), {
    kind: 'transfer_offered',
    to: 'toUserId',
    person: 'fromUserId',
    personName,
  });
}

export async function expireTransfer(db: AppHandle, id: string): Promise<void> {
  await db
    .update(vehicleTransfers)
    .set({ status: 'expired', decidedAt: new Date() })
    .where(and(eq(vehicleTransfers.id, id), eq(vehicleTransfers.status, 'pending')));
}

function decide(
  db: AppHandle,
  id: string,
  by: SQL | undefined,
  status: 'cancelled' | 'declined',
  notice: Notice
): Promise<NoticedTransfer | null> {
  return writeWithNotice(
    db,
    (h) =>
      h
        .update(vehicleTransfers)
        .set({ status, decidedAt: new Date() })
        .where(and(eq(vehicleTransfers.id, id), liveTransfer(), by))
        .returning(),
    notice
  );
}

export function cancelTransfer(
  db: AppHandle,
  id: string,
  fromUserId: string,
  personName: string
): Promise<NoticedTransfer | null> {
  return decide(db, id, eq(vehicleTransfers.fromUserId, fromUserId), 'cancelled', {
    kind: 'transfer_cancelled',
    to: 'toUserId',
    person: 'fromUserId',
    personName,
  });
}

export function declineTransfer(
  db: AppHandle,
  id: string,
  toUserId: string,
  personName: string
): Promise<NoticedTransfer | null> {
  return decide(db, id, eq(vehicleTransfers.toUserId, toUserId), 'declined', {
    kind: 'transfer_declined',
    to: 'fromUserId',
    person: 'toUserId',
    personName,
  });
}

export function toTransferView(
  transfer: VehicleTransfer,
  userId: string,
  personName: string | null
): TransferView {
  const outgoing = transfer.fromUserId === userId;
  return {
    id: transfer.id,
    vehicleId: transfer.vehicleId ?? '',
    vehicleName: transfer.vehicleName,
    direction: outgoing ? 'outgoing' : 'incoming',
    personName,
    ...(outgoing && transfer.toUserId ? { toUserId: transfer.toUserId } : {}),
    oldOwnerStays: transfer.oldOwnerStays,
    copyRoles: transfer.copyRoles,
    reminders: transfer.reminders,
    copyInsuranceCosts: transfer.copyInsuranceCosts,
    copyPhotos: transfer.copyPhotos,
    expiresAt: transfer.expiresAt,
    createdAt: transfer.createdAt,
  };
}

export interface PhotoCopyStatus {
  transferId: string;
  vehicleId: string;
  vehicleName: string;
  direction: 'incoming' | 'outgoing';
  personName: string | null;
  copying: number;
  stuck: number;
}

export interface TransferOverview {
  offers: TransferView[];
  photoCopies: PhotoCopyStatus[];
}

const thisTransfer = sql.raw('"vehicle_transfers"."id"');

function photosHandedOver(finishing: SQL): SQL {
  return sql`(select count(distinct r.photo_id) from ${handedOver}
    where h.transfer_id = ${thisTransfer} and ${stillValid} and ${finishing})`;
}

export async function listTransfers(
  db: AppHandle,
  userId: string,
  now: Date = new Date()
): Promise<TransferOverview> {
  const fromUser = aliasedTable(users, 'from_user');
  const toUser = aliasedTable(users, 'to_user');
  const finishing = canStillFinish(now, MAX_RETRY_COUNT);
  const handingOver = sql`exists (select 1 from ${photoHandOvers} ph where ph.transfer_id = ${thisTransfer})`;
  const rows = await db
    .select({
      transfer: vehicleTransfers,
      fromName: fromUser.displayName,
      toName: toUser.displayName,
      copying: photosHandedOver(finishing),
      stuck: photosHandedOver(sql`not (${finishing})`),
      invites: sql`(select count(*) from ${vehicleShares} s where s.vehicle_id = "vehicle_transfers"."vehicle_id"
        and s.status = 'pending' and (s.shared_with_id is null or s.shared_with_id <> "vehicle_transfers"."to_user_id"))`,
    })
    .from(vehicleTransfers)
    .leftJoin(fromUser, eq(fromUser.id, vehicleTransfers.fromUserId))
    .leftJoin(toUser, eq(toUser.id, vehicleTransfers.toUserId))
    .where(
      and(
        or(eq(vehicleTransfers.fromUserId, userId), eq(vehicleTransfers.toUserId, userId)),
        or(liveTransfer(), and(eq(vehicleTransfers.status, 'accepted'), handingOver))
      )
    )
    .orderBy(desc(vehicleTransfers.createdAt), desc(vehicleTransfers.id));
  const overview: TransferOverview = { offers: [], photoCopies: [] };
  for (const row of rows) {
    const view = toTransferView(
      row.transfer,
      userId,
      row.transfer.fromUserId === userId ? row.toName : row.fromName
    );
    if (row.transfer.status === 'pending') {
      overview.offers.push(
        view.direction === 'incoming' ? { ...view, pendingInvites: Number(row.invites) } : view
      );
      continue;
    }
    const counts = { copying: Number(row.copying), stuck: Number(row.stuck) };
    if (counts.copying + counts.stuck === 0) continue;
    const { id, vehicleId, vehicleName, direction, personName } = view;
    overview.photoCopies.push({
      transferId: id,
      vehicleId,
      vehicleName,
      direction,
      personName,
      ...counts,
    });
  }
  return overview;
}
