import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
import { type ShareNotification, shareNotifications, users, vehicles } from '../../db/schema';
import { NotFoundError } from '../../errors';
import { ROLE_TEMPLATES } from '../../permissions/roles';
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

type CarNotification = ShareNotification & { vehicleId: string };

const onACar = (n: ShareNotification): n is CarNotification => n.vehicleId !== null;

export interface ShareNotificationView extends Omit<CarNotification, 'personId'> {
  title: string;
  body: string;
  url: string | null;
}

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

function toNotificationView(
  { personId: _personId, ...n }: CarNotification,
  personName: string | null
): ShareNotificationView {
  return { ...n, ...describe(n, personName) };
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

export async function listShareNotifications(
  db: AppHandle,
  userId: string
): Promise<ShareNotificationView[]> {
  const rows = await db
    .select({ notification: shareNotifications, personName: users.displayName })
    .from(shareNotifications)
    .leftJoin(users, eq(users.id, shareNotifications.personId))
    .where(and(eq(shareNotifications.userId, userId), isNotNull(shareNotifications.vehicleId)))
    .orderBy(desc(shareNotifications.createdAt), desc(shareNotifications.id))
    .limit(SHARE_NOTIFICATIONS_LIMIT);
  return rows.flatMap(({ notification, personName }) =>
    onACar(notification) ? [toNotificationView(notification, personName)] : []
  );
}

export async function markShareNotificationsRead(
  db: AppHandle,
  userId: string,
  id?: string
): Promise<void> {
  const mine = eq(shareNotifications.userId, userId);
  const updated = await db
    .update(shareNotifications)
    .set({ isRead: true })
    .where(id ? and(mine, eq(shareNotifications.id, id)) : mine)
    .returning({ id: shareNotifications.id });
  if (id && updated.length === 0) throw new NotFoundError('Notification');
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
