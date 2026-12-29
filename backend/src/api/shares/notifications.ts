import { and, type Column, eq, type SQL, sql } from 'drizzle-orm';
import { rawAll, typed } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
import {
  deletionStorageNotices,
  type ShareNotification,
  shareNotifications,
  userProviders,
  users,
  vehicles,
} from '../../db/schema';
import { NotFoundError } from '../../errors';
import { ROLE_TEMPLATES } from '../../permissions/roles';
import { formatDateIn } from '../../utils/money';
import { storedTimeZone } from '../../utils/time-zone';
import { type PushPayload, queuePush } from '../push/push-service';

export type ShareNotificationKind = ShareNotification['kind'];

export const SHARE_NOTIFICATIONS_LIMIT = 50;

interface ShareEvent {
  userId: string;
  vehicleId: string;
  kind: ShareNotificationKind;
  personId?: string;
  level?: string;
}

export interface ShareNotificationView extends Omit<ShareNotification, 'personId'> {
  title: string;
  body: string;
  url: string | null;
}

const STORAGE_SETTINGS_URL = '/settings/storage';

export interface StorageNoticeView {
  id: string;
  userId: string;
  vehicleId: null;
  kind: 'storage_needed';
  vehicleName: null;
  level: null;
  isRead: boolean;
  createdAt: Date;
  photoCount: number;
  dueAt: Date;
  title: string;
  body: string;
  url: string;
}

export type NotificationView = ShareNotificationView | StorageNoticeView;

function levelName(level: string | null): string {
  return ROLE_TEMPLATES.find((template) => template.key === level)?.name ?? 'a member';
}

function describe(
  n: Pick<ShareNotification, 'kind' | 'vehicleId' | 'vehicleName' | 'level'>,
  personName: string | null
) {
  const person = personName ?? 'Someone';
  switch (n.kind) {
    case 'invited':
      return {
        title: 'New invitation',
        body: `${person} invited you to share ${n.vehicleName}`,
        url: '/dashboard',
      };
    case 'accepted':
      return {
        title: 'Invitation accepted',
        body: `${person} now has access to ${n.vehicleName}`,
        url: `/vehicles/${n.vehicleId}?tab=people`,
      };
    case 'role_changed':
      return {
        title: 'Your access changed',
        body: `You are now ${levelName(n.level)} on ${n.vehicleName}`,
        url: `/vehicles/${n.vehicleId}`,
      };
    case 'removed':
      return {
        title: 'Access removed',
        body: `You no longer have access to ${n.vehicleName}`,
        url: null,
      };
    case 'transfer_offered':
      return {
        title: 'Ownership offered',
        body: `${person} wants to make you the owner of ${n.vehicleName}`,
        url: '/dashboard',
      };
    case 'transfer_declined':
      return {
        title: 'Ownership declined',
        body: `${person} won't take over ${n.vehicleName}`,
        url: `/vehicles/${n.vehicleId}?tab=people`,
      };
    case 'transfer_cancelled':
      return {
        title: 'Ownership offer withdrawn',
        body: `${person} withdrew the offer to make you the owner of ${n.vehicleName}`,
        url: null,
      };
    case 'transfer_accepted':
      return {
        title: 'Ownership handed over',
        body: `${person} is now the owner of ${n.vehicleName}`,
        url: null,
      };
  }
}

export function sharePush(
  n: Pick<ShareNotification, 'id' | 'userId' | 'kind' | 'vehicleId' | 'vehicleName' | 'level'>,
  personName: string | null
): PendingPush {
  const { title, body, url } = describe(n, personName);
  return {
    userId: n.userId,
    payload: { title, body, tag: `share-${n.id}`, ...(url ? { url } : {}) },
  };
}

export type PendingPush = { userId: string; payload: PushPayload };

export async function recordShareEvent(tx: AppHandle, event: ShareEvent): Promise<PendingPush> {
  const vehicle = await tx
    .select({
      nickname: vehicles.nickname,
      year: vehicles.year,
      make: vehicles.make,
      model: vehicles.model,
      personName: users.displayName,
    })
    .from(vehicles)
    .leftJoin(users, eq(users.id, event.personId ?? ''))
    .where(eq(vehicles.id, event.vehicleId))
    .then(firstRow);
  if (!vehicle) throw new NotFoundError('Vehicle');
  const [row] = await tx
    .insert(shareNotifications)
    .values({
      userId: event.userId,
      vehicleId: event.vehicleId,
      kind: event.kind,
      vehicleName: vehicle.nickname ?? `${vehicle.year} ${vehicle.make} ${vehicle.model}`,
      personId: event.personId ?? null,
      level: event.level ?? null,
    })
    .returning();
  if (!row) throw new Error('Notification insert returned no row');
  return sharePush(row, vehicle.personName ?? null);
}

export function sendPushes(pending: readonly PendingPush[]): void {
  for (const { userId, payload } of pending) queuePush(userId, payload);
}

const nullAs = (column: Column) => typed(sql`null`, column);

function shareNoticeRows(userId: string): SQL {
  const n = shareNotifications;
  const notice = deletionStorageNotices;
  return sql`select ${n.id} as id, ${n.userId} as user_id, ${n.vehicleId} as vehicle_id, ${n.kind} as kind,
      ${n.vehicleName} as vehicle_name, ${n.level} as level, ${n.isRead} as is_read, ${n.createdAt} as created_at,
      ${users.displayName} as person_name, ${nullAs(notice.photoCount)} as photo_count,
      ${nullAs(notice.dueAt)} as due_at, ${nullAs(users.timeZone)} as time_zone, 0 as pinned
    from ${n} left join ${users} on ${eq(users.id, n.personId)}
    where ${eq(n.userId, userId)}`;
}

function storageNoticeRows(userId: string): SQL {
  const n = deletionStorageNotices;
  const stillDue = sql`exists (select 1 from ${users} l where l.id = ${n.leaverId} and l.deletion_due_at = ${n.dueAt})`;
  const hasStorage = sql`exists (select 1 from ${userProviders} s where s.user_id = ${n.recipientId} and s.domain = 'storage' and s.status <> 'disabled')`;
  return sql`select ${n.id}, ${n.recipientId}, ${nullAs(shareNotifications.vehicleId)}, 'storage_needed',
      ${nullAs(shareNotifications.vehicleName)}, ${nullAs(shareNotifications.level)}, ${n.isRead}, ${n.createdAt},
      ${nullAs(users.displayName)}, ${n.photoCount}, ${n.dueAt}, ${users.timeZone},
      case when ${n.isRead} then 0 else 1 end
    from ${n} inner join ${users} on ${eq(users.id, n.recipientId)}
    where ${eq(n.recipientId, userId)} and ${stillDue} and not ${hasStorage}`;
}

interface NotificationRow {
  id: string;
  user_id: string;
  vehicle_id: string | null;
  kind: string;
  vehicle_name: string | null;
  level: string | null;
  is_read: unknown;
  created_at: unknown;
  person_name: string | null;
  photo_count: unknown;
  due_at: unknown;
  time_zone: string | null;
}

function purgeDay(dueAt: Date, timeZone: string | null): string {
  return formatDateIn('en-US', dueAt, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: storedTimeZone(timeZone) ?? 'UTC',
  });
}

function toStorageNoticeView(row: NotificationRow, base: StorageNoticeBase): StorageNoticeView {
  const photoCount = Number(row.photo_count);
  const dueAt = deletionStorageNotices.dueAt.mapFromDriverValue(row.due_at) as Date;
  const photosLabel = photoCount === 1 ? '1 photo' : `${photoCount} photos`;
  return {
    id: base.id,
    userId: base.userId,
    vehicleId: null,
    kind: 'storage_needed',
    vehicleName: null,
    level: null,
    isRead: base.isRead,
    createdAt: base.createdAt,
    photoCount,
    dueAt,
    title: 'Connect photo storage',
    body: `${photosLabel} handed over to you will be removed on ${purgeDay(dueAt, row.time_zone)}. Connect storage to keep them.`,
    url: STORAGE_SETTINGS_URL,
  };
}

type StorageNoticeBase = Pick<StorageNoticeView, 'id' | 'userId' | 'isRead' | 'createdAt'>;

function toView(row: NotificationRow): NotificationView {
  const isRead = shareNotifications.isRead.mapFromDriverValue(row.is_read) as boolean;
  const createdAt = shareNotifications.createdAt.mapFromDriverValue(row.created_at) as Date;
  if (row.kind === 'storage_needed') {
    return toStorageNoticeView(row, { id: row.id, userId: row.user_id, isRead, createdAt });
  }
  const notice = {
    id: row.id,
    userId: row.user_id,
    vehicleId: row.vehicle_id as string,
    kind: row.kind as ShareNotificationKind,
    vehicleName: row.vehicle_name as string,
    level: row.level,
    isRead,
    createdAt,
  };
  return { ...notice, ...describe(notice, row.person_name) };
}

export async function listShareNotifications(
  db: AppHandle,
  userId: string
): Promise<NotificationView[]> {
  const rows = await rawAll<NotificationRow>(
    db,
    sql`select * from (${shareNoticeRows(userId)} union all ${storageNoticeRows(userId)}) listed
      order by listed.pinned desc, listed.created_at desc, listed.id desc limit ${SHARE_NOTIFICATIONS_LIMIT}`
  );
  return rows.map(toView);
}

async function markOneReadInOneStatement(db: AppHandle, share: SQL, notice: SQL): Promise<number> {
  const [row] = await rawAll<{ updated: number | string }>(
    db,
    sql`with a as (update ${shareNotifications} set is_read = true where ${share} returning 1),
      b as (update ${deletionStorageNotices} set is_read = true where ${notice} returning 1)
      select (select count(*) from a) + (select count(*) from b) as updated`
  );
  return Number(row?.updated ?? 0);
}

async function markOneReadInSteps(db: AppHandle, share: SQL, notice: SQL): Promise<number> {
  const shares = await db
    .update(shareNotifications)
    .set({ isRead: true })
    .where(share)
    .returning({ id: shareNotifications.id });
  if (shares.length > 0) return shares.length;
  const notices = await db
    .update(deletionStorageNotices)
    .set({ isRead: true })
    .where(notice)
    .returning({ id: deletionStorageNotices.id });
  return notices.length;
}

async function markOneRead(db: AppHandle, userId: string, id: string): Promise<void> {
  const share = sql`${shareNotifications.userId} = ${userId} and ${shareNotifications.id} = ${id}`;
  const notice = sql`${deletionStorageNotices.recipientId} = ${userId} and ${deletionStorageNotices.id} = ${id}`;
  const updated = dbCapabilities().oneStatement
    ? await markOneReadInOneStatement(db, share, notice)
    : await markOneReadInSteps(db, share, notice);
  if (updated === 0) throw new NotFoundError('Notification');
}

export async function markShareNotificationsRead(
  db: AppHandle,
  userId: string,
  id?: string
): Promise<void> {
  if (id) return markOneRead(db, userId, id);
  await db
    .update(shareNotifications)
    .set({ isRead: true })
    .where(eq(shareNotifications.userId, userId));
}

export async function settleInvitationNotices(
  db: AppHandle,
  userId: string,
  vehicleId: string
): Promise<void> {
  await db
    .update(shareNotifications)
    .set({ isRead: true })
    .where(
      and(
        eq(shareNotifications.userId, userId),
        eq(shareNotifications.vehicleId, vehicleId),
        eq(shareNotifications.kind, 'invited')
      )
    );
}
