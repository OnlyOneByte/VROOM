// vehicle_shares.ownerId is a denormalized copy for listing only; never use it as the access gate.

import {
  and,
  count,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { CONFIG } from '../../config';
import type { AsyncAppDatabase, AsyncHandle } from '../../db/async-sqlite';
import { aliasedColumns, decodeAliased, nullColumns, rawAll } from '../../db/dialect';
import type { NewVehicleShare, VehicleShare } from '../../db/schema';
import { photos, users, vehicleShares, vehicles } from '../../db/schema';
import { BaseRepository } from '../../utils/repository';

interface AcceptedShareAccess {
  shareId: string;
  vehicleId: string;
  level: string;
  ownerId: string;
  ownerName: string;
}

type PublicShare = Omit<VehicleShare, 'financialsShownBy'>;

export interface GrantedShare extends PublicShare {
  showsFinancials: boolean;
  financialsViaRole: boolean;
  managesAccess?: boolean;
  sharedWithEmail: string | null;
  sharedWithName: string | null;
  expired: boolean;
  photoBytes?: number;
  photoCapBytes?: number;
}

export type SharesWithUsage = { share: GrantedShare; photoBytes: number }[];

export interface ReceivedShare extends PublicShare {
  vehicleName: string;
  sharedBy: string;
}

// Must match the partial unique index vehicle_shares_active_idx in db/sqlite/schema.ts; changing either requires a migration.
export const ACTIVE_SHARE_STATUSES = ['pending', 'accepted'] as const;

type ActiveShareStatus = (typeof ACTIVE_SHARE_STATUSES)[number];

export function isActiveShareStatus(status: string): status is ActiveShareStatus {
  return ACTIVE_SHARE_STATUSES.includes(status as ActiveShareStatus);
}

export function inviteExpiry(now = new Date()): Date {
  return new Date(now.getTime() + CONFIG.signup.inviteTtlDays * 24 * 60 * 60 * 1000);
}

export function isExpiredInvite(
  share: Pick<VehicleShare, 'status' | 'expiresAt'>,
  now = new Date()
): boolean {
  return share.status === 'pending' && share.expiresAt !== null && share.expiresAt <= now;
}

export function notExpired(now = new Date()) {
  return or(isNull(vehicleShares.expiresAt), gt(vehicleShares.expiresAt, now));
}

// Only a share the invitee accepted identifies them to the owner; every other status stays anonymous.
export function toOwnerView(
  share: VehicleShare,
  invitee: { sharedWithEmail: string | null; sharedWithName: string | null } = {
    sharedWithEmail: null,
    sharedWithName: null,
  }
): GrantedShare {
  const identified = share.status === 'accepted';
  const { financialsShownBy, ...rest } = share;
  return {
    ...rest,
    showsFinancials: share.level === 'co_owner' || (!identified && financialsShownBy !== null),
    financialsViaRole: share.level === 'co_owner',
    sharedWithId: identified ? share.sharedWithId : null,
    sharedWithEmail: identified ? invitee.sharedWithEmail : share.invitedEmail,
    sharedWithName: identified ? invitee.sharedWithName : null,
    expired: isExpiredInvite(share),
  };
}

export async function findInviteeId(
  db: Pick<AsyncAppDatabase, 'select'>,
  email: string
): Promise<string | null> {
  const [match] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  return match?.id ?? null;
}

export async function attachPendingInvites(
  tx: AsyncHandle,
  userId: string,
  email: string
): Promise<void> {
  await tx
    .update(vehicleShares)
    .set({ sharedWithId: userId })
    .where(
      and(
        isNull(vehicleShares.sharedWithId),
        eq(vehicleShares.status, 'pending'),
        eq(vehicleShares.invitedEmail, email),
        notExpired(),
        sql`${vehicleShares.vehicleId} not in (select v.id from vehicles v where v.user_id = ${userId})`,
        sql`${vehicleShares.vehicleId} not in (select s.vehicle_id from vehicle_shares s where s.shared_with_id = ${userId} and s.status in (${sql.join(
          ACTIVE_SHARE_STATUSES.map((status) => sql`${status}`),
          sql`, `
        )}))`
      )
    );
}

export class VehicleShareRepository extends BaseRepository<VehicleShare, NewVehicleShare> {
  constructor(db: AsyncAppDatabase) {
    super(db, vehicleShares);
  }

  async findActiveInvite(
    vehicleId: string,
    email: string,
    inviteeId: string | null
  ): Promise<VehicleShare | null> {
    const sameInvitee = sql`lower(${vehicleShares.invitedEmail}) = ${email}`;
    const rows = await this.db
      .select()
      .from(vehicleShares)
      .where(
        and(
          eq(vehicleShares.vehicleId, vehicleId),
          inArray(vehicleShares.status, [...ACTIVE_SHARE_STATUSES]),
          inviteeId ? or(eq(vehicleShares.sharedWithId, inviteeId), sameInvitee) : sameInvitee
        )
      )
      .orderBy(vehicleShares.createdAt, vehicleShares.id);
    return rows.find((row) => !isExpiredInvite(row)) ?? rows[0] ?? null;
  }

  async inviteContext(
    vehicleId: string,
    ownerId: string,
    email: string
  ): Promise<{
    ownerEmail: string | null;
    inviteeId: string | null;
    existing: VehicleShare | null;
    openInvites: number;
  }> {
    const invitee = sql`(select ${users.id} from ${users} where ${eq(users.email, email)} limit 1)`;
    const column = (name: string) =>
      sql.raw(`s${Object.keys(getTableColumns(vehicleShares)).indexOf(name)}`);
    const open = sql`(select count(*) from ${vehicleShares} where ${and(eq(vehicleShares.vehicleId, vehicleId), eq(vehicleShares.status, 'pending'), notExpired())})`;
    const rows = await rawAll<Record<string, unknown>>(
      this.db,
      sql`select * from (select 'share' as k, cast(null as text) as owner_email, cast(null as text) as invitee_id, cast(null as integer) as open_invites, ${aliasedColumns(vehicleShares, 's')} from ${vehicleShares} where ${and(
        eq(vehicleShares.vehicleId, vehicleId),
        inArray(vehicleShares.status, [...ACTIVE_SHARE_STATUSES]),
        or(
          sql`${vehicleShares.sharedWithId} = ${invitee}`,
          sql`lower(${vehicleShares.invitedEmail}) = ${email}`
        )
      )}
      union all select 'ctx', (select ${users.email} from ${users} where ${eq(users.id, ownerId)}), ${invitee}, ${open}, ${nullColumns(vehicleShares)}) invite order by k, ${column('createdAt')}, ${column('id')}`
    );
    const ctx = rows.find((row) => row.k === 'ctx');
    const shares = rows
      .filter((row) => row.k === 'share')
      .map((row) => decodeAliased<VehicleShare>(vehicleShares, row, 's'));
    return {
      ownerEmail: (ctx?.owner_email as string | null) ?? null,
      inviteeId: (ctx?.invitee_id as string | null) ?? null,
      existing: shares.find((row) => !isExpiredInvite(row)) ?? shares[0] ?? null,
      openInvites: Number(ctx?.open_invites ?? 0),
    };
  }

  async countOpenInvites(vehicleId: string): Promise<number> {
    const [row] = await this.db
      .select({ open: count() })
      .from(vehicleShares)
      .where(
        and(
          eq(vehicleShares.vehicleId, vehicleId),
          eq(vehicleShares.status, 'pending'),
          notExpired()
        )
      );
    return Number(row?.open ?? 0);
  }

  findByOwner(ownerId: string): Promise<GrantedShare[]> {
    return this.findGranted(
      inArray(
        vehicleShares.vehicleId,
        this.db.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.userId, ownerId))
      )
    );
  }

  findByVehicle(vehicleId: string): Promise<GrantedShare[]> {
    return this.findGranted(eq(vehicleShares.vehicleId, vehicleId));
  }

  findByVehicleWithUsage(vehicleId: string, ownerId: string): Promise<SharesWithUsage> {
    return this.findGrantedWithUsage(eq(vehicleShares.vehicleId, vehicleId), ownerId);
  }

  private async findGrantedWithUsage(where: SQL, ownerId: string): Promise<SharesWithUsage> {
    const used = sql<number>`(select coalesce(sum(${photos.fileSize}), 0) from ${photos} where ${photos.userId} = ${ownerId} and ${photos.createdBy} = ${vehicleShares.sharedWithId})`;
    const rows = await this.db
      .select({
        share: vehicleShares,
        sharedWithEmail: users.email,
        sharedWithName: users.displayName,
        used: used.mapWith(Number),
      })
      .from(vehicleShares)
      .leftJoin(users, eq(users.id, vehicleShares.sharedWithId))
      .where(where)
      .orderBy(vehicleShares.createdAt, vehicleShares.id);
    return rows.map((r) => ({ share: toOwnerView(r.share, r), photoBytes: Number(r.used) || 0 }));
  }

  private async findGranted(where: SQL): Promise<GrantedShare[]> {
    const rows = await this.db
      .select({
        share: vehicleShares,
        sharedWithEmail: users.email,
        sharedWithName: users.displayName,
      })
      .from(vehicleShares)
      .leftJoin(users, eq(users.id, vehicleShares.sharedWithId))
      .where(where)
      .orderBy(vehicleShares.createdAt, vehicleShares.id);
    return rows.map((r) => toOwnerView(r.share, r));
  }

  async findReceivedByUser(sharedWithId: string): Promise<ReceivedShare[]> {
    const rows = await this.db
      .select({
        share: vehicleShares,
        nickname: vehicles.nickname,
        make: vehicles.make,
        model: vehicles.model,
        year: vehicles.year,
        ownerId: vehicles.userId,
        ownerName: users.displayName,
      })
      .from(vehicleShares)
      .innerJoin(vehicles, eq(vehicles.id, vehicleShares.vehicleId))
      .innerJoin(users, eq(users.id, vehicles.userId))
      .where(eq(vehicleShares.sharedWithId, sharedWithId))
      .orderBy(vehicleShares.createdAt, vehicleShares.id);
    return rows
      .filter((r) => isActiveShareStatus(r.share.status) && !isExpiredInvite(r.share))
      .map(({ share: { financialsShownBy: _shownBy, ...share }, ...r }) => ({
        ...share,
        ownerId: r.ownerId,
        vehicleName: r.nickname ?? `${r.year} ${r.make} ${r.model}`,
        sharedBy: r.ownerName,
      }));
  }

  async findAcceptedAccessForUser(sharedWithId: string): Promise<AcceptedShareAccess[]> {
    const rows = await this.db
      .select({
        shareId: vehicleShares.id,
        vehicleId: vehicleShares.vehicleId,
        level: vehicleShares.level,
        ownerId: vehicles.userId,
        ownerName: users.displayName,
      })
      .from(vehicleShares)
      .innerJoin(vehicles, eq(vehicles.id, vehicleShares.vehicleId))
      .innerJoin(users, eq(users.id, vehicles.userId))
      .where(
        and(eq(vehicleShares.sharedWithId, sharedWithId), eq(vehicleShares.status, 'accepted'))
      );
    return rows;
  }

  async findByIdAndSharedWith(id: string, sharedWithId: string): Promise<VehicleShare | null> {
    const [row] = await this.db
      .select()
      .from(vehicleShares)
      .where(and(eq(vehicleShares.id, id), eq(vehicleShares.sharedWithId, sharedWithId)))
      .limit(1);
    return row ?? null;
  }
}
