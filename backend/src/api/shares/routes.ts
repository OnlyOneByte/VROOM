import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { AsyncHandle, AsyncTransaction } from '../../db/async-sqlite';
import { firstRow } from '../../db/first-row';
import { lockRows } from '../../db/row-locks';
import {
  type NewVehicleShare,
  permissionOverrides,
  roleAssignments,
  rolePermissions,
  type VehicleShare,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import type { ApiResponse } from '../../errors';
import {
  ConflictError,
  ForbiddenError,
  isUniqueConstraintError,
  NotFoundError,
  OpenInvitesFullError,
  ValidationError,
} from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { rateLimiter } from '../../middleware/rate-limit';
import {
  authorize,
  deferrable,
  ownAccount,
  type ResourceOf,
  vehicleParam,
} from '../../permissions/authorize';
import {
  carAtCheck,
  changeShareRole,
  endVehicleMembership,
  FINANCIAL_READS,
  grantShareRole,
  loadResolver,
  memberAccessFor,
  refuseOverManager,
  refuseUnheld,
  requestResolver,
  resolverFor,
  SHARE_LEVELS,
  setShownFinancials,
  shareRoleId,
} from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { ROLE_TEMPLATES } from '../../permissions/roles';
import { commonSchemas, zValidator } from '../../utils/validation';
import { ARCHIVED_CAR_MESSAGE } from '../../utils/vehicle-access';
import { isReservedAccount } from '../auth/demo-account';
import { carShareEnabled, ensureMemberDriver } from '../drivers/repository';
import {
  listShareNotifications,
  markShareNotificationsRead,
  type PendingPush,
  recordShareEvent,
  sendPushes,
  settleInvitationNotices,
} from './notifications';
import {
  ACTIVE_SHARE_STATUSES,
  type GrantedShare,
  inviteExpiry,
  isActiveShareStatus,
  isExpiredInvite,
  type ReceivedShare,
  type SharesWithUsage,
  toOwnerView,
} from './repository';

const routes = new Hono();

routes.use('*', requireAuth);
routes.use('*', changeTracker);

const LEVELS = SHARE_LEVELS;

const inviteLimiter = rateLimiter({
  windowMs: 60 * 60 * 1000,
  limit: CONFIG.sharing.invitesPerHour,
  message: 'You have sent a lot of invitations in the last hour. Try again later.',
  keyGenerator: (c) => `share-invites:${c.get('user').id}`,
});

function refuseOverOpenInvites(open: number): void {
  if (open >= CONFIG.sharing.openInvitesPerVehicle) {
    throw new OpenInvitesFullError(
      `This vehicle already has ${open} open invitations. Cancel one, or wait until one is answered or expires.`
    );
  }
}

const ANY_STATUS = ['pending', 'accepted', 'declined', 'revoked'] as const;

interface Transition {
  check?: (tx: AsyncTransaction, before: VehicleShare) => Promise<void>;
  afterwards: (tx: AsyncTransaction, before: VehicleShare, after: VehicleShare) => Promise<void>;
}

function transitionShare(
  id: string,
  from: readonly string[],
  change: {
    status?: string;
    level?: string;
    expiresAt?: Date | null;
    financialsShownBy?: string | null;
  },
  { check, afterwards }: Transition
): Promise<VehicleShare> {
  return appContext().asyncDb.transaction(async (tx) => {
    const before = await tx
      .select()
      .from(vehicleShares)
      .where(eq(vehicleShares.id, id))
      .then(firstRow);
    if (!before || !from.includes(before.status)) {
      throw new ConflictError('This share changed in the meantime. Reload and try again');
    }
    await check?.(tx, before);
    const [after] = await tx
      .update(vehicleShares)
      .set({ ...change, updatedAt: new Date() })
      .where(
        and(
          eq(vehicleShares.id, id),
          eq(vehicleShares.status, before.status),
          eq(vehicleShares.level, before.level)
        )
      )
      .returning();
    if (!after) throw new ConflictError('This share changed in the meantime. Reload and try again');
    await afterwards(tx, before, after);
    return after;
  });
}

async function recordInvite(
  tx: AsyncTransaction,
  share: VehicleShare,
  ownerId: string,
  pushes: PendingPush[]
): Promise<void> {
  if (!share.sharedWithId) return;
  pushes.push(
    await recordShareEvent(tx, {
      userId: share.sharedWithId,
      vehicleId: share.vehicleId,
      kind: 'invited',
      personId: ownerId,
      level: share.level,
    })
  );
}

function renewInvite(
  id: string,
  change: { ownerId: string; level?: string; financialsShownBy?: string | null },
  pushes: PendingPush[],
  check?: Transition['check']
): Promise<VehicleShare> {
  return transitionShare(
    id,
    ['pending'],
    { ...change, expiresAt: inviteExpiry() },
    { check, afterwards: (tx, _before, after) => recordInvite(tx, after, change.ownerId, pushes) }
  );
}

function createInvite(values: NewVehicleShare, pushes: PendingPush[]): Promise<VehicleShare> {
  if (!values.sharedWithId) return repos().vehicleShares.create(values);
  return appContext().asyncDb.transaction(async (tx) => {
    const [row] = await tx.insert(vehicleShares).values(values).returning();
    if (!row) throw new Error('Invitation insert returned no row');
    await recordInvite(tx, row, values.ownerId, pushes);
    return row;
  });
}

const inviteSchema = z.object({
  vehicleId: z.string().min(1, 'Vehicle ID is required'),
  email: z.string().email('A valid invitee email is required'),
  level: z.enum(LEVELS),
  showFinancials: z.boolean().optional(),
});

const levelSchema = z.object({ level: z.enum(LEVELS) });

const fromInviteVehicle: ResourceOf = deferrable(
  (c) => ({
    kind: 'vehicle',
    vehicleId: (c.req.valid('json' as never) as { vehicleId: string }).vehicleId,
  }),
  (c) => [(c.req.valid('json' as never) as { vehicleId: string }).vehicleId]
);

const fromShare: ResourceOf = async (c) => {
  const share = await repos().vehicleShares.findById(c.req.param('id') ?? '');
  if (!share) throw new NotFoundError('Share');
  const vehicle: Resource = { kind: 'vehicle', vehicleId: share.vehicleId };
  const decision = (await loadResolver(c, [vehicle])).can('vehicle.read', vehicle);
  if (!decision.allow && decision.reason === 'not_found') throw new NotFoundError('Share');
  return vehicle;
};

async function vehicleOwnerId(tx: AsyncHandle, vehicleId: string): Promise<string | null> {
  const row = await tx
    .select({ userId: vehicles.userId })
    .from(vehicles)
    .where(eq(vehicles.id, vehicleId))
    .then(firstRow);
  return row?.userId ?? null;
}

function holdsOn(c: Context, vehicleId: string): (permission: string) => boolean {
  const resolver = requestResolver(c);
  const vehicle: Resource = { kind: 'vehicle', vehicleId };
  return (permission) => resolver.can(permission, vehicle).allow;
}

function refuseCoOwnerUnlessOwner(
  c: Context,
  ownerId: string | null,
  levels: readonly string[]
): void {
  if (levels.includes('co_owner') && c.get('user').id !== ownerId) {
    throw new ForbiddenError('Only the owner can add, change or remove a co-owner');
  }
}

async function stillShowsFinancials(
  tx: AsyncHandle,
  share: VehicleShare,
  shownBy: string,
  ownerId: string
): Promise<boolean> {
  if (shownBy === ownerId) return true;
  const vehicle: Resource = { kind: 'vehicle', vehicleId: share.vehicleId };
  const setter = await resolverFor(shownBy, [vehicle], tx);
  return FINANCIAL_READS.every((permission) => setter.can(permission, vehicle).allow);
}

function refuseUnheldLevel(c: Context, vehicleId: string, level: string): void {
  const granted = ROLE_TEMPLATES.find((template) => template.key === level)?.permissions ?? [];
  const holds = holdsOn(c, vehicleId);
  if (c.get('resolver')?.archivedOf(vehicleId) && !granted.every(holds)) {
    throw new ValidationError(ARCHIVED_CAR_MESSAGE);
  }
  refuseUnheld(granted, holds);
}

async function refuseOverSharee(
  c: Context,
  tx: AsyncHandle,
  share: VehicleShare,
  ownerId: string | null,
  removesOverrides: boolean
): Promise<void> {
  if (!share.sharedWithId || !ownerId || c.get('user').id === ownerId) return;
  await refuseOverManager(
    tx,
    {
      vehicleId: share.vehicleId,
      ownerId,
      actorId: c.get('user').id,
      targetId: share.sharedWithId,
    },
    []
  );
  const heldRows = await tx
    .select({ permission: rolePermissions.permission })
    .from(roleAssignments)
    .innerJoin(rolePermissions, eq(rolePermissions.roleId, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.userId, share.sharedWithId),
        eq(roleAssignments.scopeId, share.vehicleId)
      )
    );
  const held = heldRows.map((row) => row.permission);
  refuseUnheld([...new Set(held)], holdsOn(c, share.vehicleId));
  const ownerSet = await tx
    .select({ id: roleAssignments.id })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.userId, share.sharedWithId),
        eq(roleAssignments.scopeId, share.vehicleId),
        eq(roleAssignments.grantedBy, ownerId),
        notInArray(roleAssignments.roleId, [shareRoleId('editor'), shareRoleId('viewer')])
      )
    )
    .then(firstRow);
  if (ownerSet) throw new ForbiddenError('Only the owner can change what the owner set');
  if (!removesOverrides) return;
  const overrides = await tx
    .select({ permission: permissionOverrides.permission, setBy: permissionOverrides.setBy })
    .from(permissionOverrides)
    .where(
      and(
        eq(permissionOverrides.userId, share.sharedWithId),
        eq(permissionOverrides.scope, 'vehicle'),
        eq(permissionOverrides.scopeId, share.vehicleId)
      )
    );
  refuseUnheld(
    [...new Set(overrides.map((override) => override.permission))],
    holdsOn(c, share.vehicleId)
  );
  if (overrides.some((override) => override.setBy === ownerId)) {
    throw new ForbiddenError('Only the owner can change what the owner set');
  }
}

routes.post(
  '/',
  zValidator('json', inviteSchema),
  authorize(fromInviteVehicle),
  inviteLimiter,
  async (c) => {
    const user = c.get('user');
    const { vehicleId, level } = c.req.valid('json');
    const email = c.req.valid('json').email.trim().toLowerCase();

    const vehicle =
      carAtCheck(c, vehicleId)?.vehicle ?? (await repos().vehicles.findById(vehicleId));
    if (!vehicle) throw new NotFoundError('Vehicle');
    const invite = await repos().vehicleShares.inviteContext(vehicleId, vehicle.userId, email);

    if (email === user.email.toLowerCase()) {
      throw new ValidationError('You cannot share a vehicle with yourself');
    }
    if (email === invite.ownerEmail?.toLowerCase()) {
      throw new ValidationError('The owner already has access to this vehicle');
    }
    if (isReservedAccount(email, invite.inviteeId)) {
      throw new ValidationError('This account cannot be invited');
    }
    refuseUnheldLevel(c, vehicleId, level);
    refuseCoOwnerUnlessOwner(c, vehicle.userId, [level]);
    const financialsShownBy =
      c.req.valid('json').showFinancials && level !== 'co_owner' ? user.id : null;
    if (financialsShownBy) refuseUnheld([...FINANCIAL_READS], holdsOn(c, vehicleId));

    const { inviteeId, existing } = invite;

    const alreadyShared = new ConflictError('This vehicle is already shared with that email');
    if (existing && !isExpiredInvite(existing)) throw alreadyShared;
    refuseOverOpenInvites(invite.openInvites);

    const pushes: PendingPush[] = [];
    const created = await (existing
      ? renewInvite(
          existing.id,
          { ownerId: vehicle.userId, level, financialsShownBy },
          pushes,
          async (_, before) => {
            if (!isExpiredInvite(before)) throw alreadyShared;
          }
        )
      : createInvite(
          {
            vehicleId,
            ownerId: vehicle.userId,
            sharedWithId: inviteeId,
            level,
            status: 'pending',
            invitedEmail: email,
            financialsShownBy,
            expiresAt: inviteExpiry(),
          },
          pushes
        )
    ).catch((error: unknown) => {
      if (isUniqueConstraintError(error)) throw alreadyShared;
      throw error;
    });
    sendPushes(pushes);

    const response: ApiResponse<GrantedShare> = {
      success: true,
      data: withoutShareOwner(c, toOwnerView(created), vehicle.userId),
      message: 'Invitation sent. They will see it when they sign in to VROOM with that email.',
    };
    return c.json(response, 201);
  }
);

function withoutShownBy({ financialsShownBy: _shownBy, ...share }: VehicleShare) {
  return share;
}

function withoutShareOwner<T extends { ownerId: string }>(
  c: Context,
  share: T,
  ownerId: string | null
): T {
  if (ownerId !== null && ownerId === c.get('user').id) return share;
  const { ownerId: _ownerId, ...rest } = share;
  return rest as T;
}

async function withFinancialsAll(shares: GrantedShare[]): Promise<GrantedShare[]> {
  const accepted = shares.filter((s) => s.status === 'accepted' && s.sharedWithId);
  const access = await memberAccessFor(
    accepted.flatMap((s) => (s.sharedWithId ? [s.sharedWithId] : [])),
    accepted.map((s) => s.vehicleId)
  );
  return shares.map((share) => {
    const member = share.sharedWithId ? access.resolvers.get(share.sharedWithId) : undefined;
    if (share.status !== 'accepted' || !share.sharedWithId || !member) return share;
    const vehicle: Resource = { kind: 'vehicle', vehicleId: share.vehicleId };
    const showsFinancials = FINANCIAL_READS.every((p) => member.can(p, vehicle).allow);
    const financialsViaRole =
      showsFinancials && access.rolesGrant(share.sharedWithId, share.vehicleId, FINANCIAL_READS);
    const managesAccess = member.can('vehicle.share.manage', vehicle).allow;
    return { ...share, showsFinancials, financialsViaRole, managesAccess };
  });
}

async function withFinancials(share: GrantedShare): Promise<GrantedShare> {
  const [shown] = await withFinancialsAll([share]);
  return shown ?? share;
}

async function withUsage(rows: SharesWithUsage): Promise<GrantedShare[]> {
  const withAccess = await withFinancialsAll(rows.map((row) => row.share));
  return withAccess.map((s, i) => ({
    ...s,
    photoBytes: s.sharedWithId ? (rows[i]?.photoBytes ?? 0) : 0,
    photoCapBytes: CONFIG.shareePhotoCapBytes,
  }));
}

routes.get(
  '/vehicle/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(vehicleParam('id')),
  async (c) => {
    const { id } = c.req.valid('param');
    const ownerId =
      carAtCheck(c, id)?.vehicle.userId ?? (await vehicleOwnerId(appContext().asyncDb, id));
    if (!ownerId) throw new NotFoundError('Vehicle');
    if (c.get('user').id === ownerId) {
      const rows = (await repos().vehicleShares.findByVehicleWithUsage(id, ownerId)).filter((row) =>
        isActiveShareStatus(row.share.status)
      );
      return c.json({ success: true, data: await withUsage(rows) });
    }
    const shares = (await repos().vehicleShares.findByVehicle(id)).filter((s) =>
      isActiveShareStatus(s.status)
    );
    const listed = await withFinancialsAll(shares);
    return c.json({
      success: true,
      data: listed.map(({ invitedEmail: _invited, ...s }) => withoutShareOwner(c, s, ownerId)),
    });
  }
);

routes.put(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', levelSchema),
  authorize(fromShare),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    const { level } = c.req.valid('json');

    const share = await repos().vehicleShares.findById(id);
    if (!share) {
      throw new NotFoundError('Share');
    }
    if (!isActiveShareStatus(share.status)) {
      throw new ConflictError('This share is no longer active');
    }
    refuseUnheldLevel(c, share.vehicleId, level);

    let ownerId: string | null = null;
    const pushes: PendingPush[] = [];
    const updated = await transitionShare(
      id,
      ACTIVE_SHARE_STATUSES,
      { level },
      {
        check: async (tx, before) => {
          if (before.sharedWithId === user.id) {
            throw new ForbiddenError("You can't change your own access");
          }
          ownerId = await vehicleOwnerId(tx, before.vehicleId);
          refuseCoOwnerUnlessOwner(c, ownerId, [level, before.level]);
          await refuseOverSharee(c, tx, before, ownerId, false);
        },
        afterwards: async (tx, before, row) => {
          if (row.status === 'accepted' && row.sharedWithId) {
            await changeShareRole(
              tx,
              {
                vehicleId: row.vehicleId,
                sharedWithId: row.sharedWithId,
                level,
                grantedBy: ownerId ?? user.id,
              },
              before.level
            );
            if (before.level !== level) {
              pushes.push(
                await recordShareEvent(tx, {
                  userId: row.sharedWithId,
                  vehicleId: row.vehicleId,
                  kind: 'role_changed',
                  level,
                })
              );
            }
          }
        },
      }
    );
    sendPushes(pushes);
    return c.json({
      success: true,
      data: withoutShareOwner(c, await withFinancials(toOwnerView(updated)), ownerId),
      message: 'Share level updated',
    });
  }
);

routes.delete(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(fromShare),
  async (c) => {
    const { id } = c.req.valid('param');
    const pushes: PendingPush[] = [];
    await transitionShare(
      id,
      ANY_STATUS,
      { status: 'revoked' },
      {
        check: async (tx, before) => {
          if (before.sharedWithId === c.get('user').id) {
            throw new ForbiddenError('To leave this vehicle, decline the share');
          }
          const ownerId = await vehicleOwnerId(tx, before.vehicleId);
          refuseCoOwnerUnlessOwner(c, ownerId, [before.level]);
          await refuseOverSharee(c, tx, before, ownerId, true);
        },
        afterwards: async (tx, before) => {
          if (before.status === 'accepted' && before.sharedWithId) {
            await endVehicleMembership(tx, before.vehicleId, before.sharedWithId);
            pushes.push(
              await recordShareEvent(tx, {
                userId: before.sharedWithId,
                vehicleId: before.vehicleId,
                kind: 'removed',
              })
            );
          }
        },
      }
    );
    sendPushes(pushes);
    return c.json({ success: true, message: 'Share revoked' });
  }
);

interface FinancialsChange {
  share: VehicleShare;
  show: boolean;
  actorId: string;
  ownerId: string | null;
}

const OWNER_SET = 'Only the owner can change what the owner set';

/** Reads an active share and holds it, so no other change to it lands until this one commits. */
async function lockedShare(tx: AsyncHandle, id: string): Promise<VehicleShare> {
  await lockRows(tx, 'no key update', [
    sql`select 1 from ${vehicleShares} where ${eq(vehicleShares.id, id)}`,
  ]);
  const share = await tx
    .select()
    .from(vehicleShares)
    .where(eq(vehicleShares.id, id))
    .then(firstRow);
  if (!share) throw new NotFoundError('Share');
  if (!isActiveShareStatus(share.status)) {
    throw new ConflictError('This share is no longer active');
  }
  return share;
}

async function setInvitationFinancials(tx: AsyncHandle, change: FinancialsChange) {
  const { share, show, actorId, ownerId } = change;
  if (share.financialsShownBy === ownerId && actorId !== ownerId) {
    throw new ForbiddenError(OWNER_SET);
  }
  await tx
    .update(vehicleShares)
    .set({ financialsShownBy: show ? actorId : null, updatedAt: new Date() })
    .where(eq(vehicleShares.id, share.id));
}

async function setMemberFinancials(tx: AsyncHandle, change: FinancialsChange) {
  const { share, show, actorId, ownerId } = change;
  if (!share.sharedWithId) throw new ConflictError('This share is no longer active');
  const member = { vehicleId: share.vehicleId, userId: share.sharedWithId };
  const guard = { ...member, ownerId, actorId, targetId: share.sharedWithId };
  await refuseOverManager(tx, guard, show ? [...FINANCIAL_READS] : []);
  const setByOwner = await tx
    .select({ id: permissionOverrides.id })
    .from(permissionOverrides)
    .where(
      and(
        eq(permissionOverrides.userId, member.userId),
        eq(permissionOverrides.scope, 'vehicle'),
        eq(permissionOverrides.scopeId, member.vehicleId),
        inArray(permissionOverrides.permission, [...FINANCIAL_READS]),
        eq(permissionOverrides.setBy, ownerId ?? '')
      )
    )
    .then(firstRow);
  if (setByOwner && actorId !== ownerId) throw new ForbiddenError(OWNER_SET);
  await setShownFinancials(tx, { ...member, setBy: actorId }, show);
}

routes.put(
  '/:id/financials',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', z.strictObject({ show: z.boolean() })),
  authorize(fromShare),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    const { show } = c.req.valid('json');
    await appContext().asyncDb.transaction(async (tx) => {
      const share = await lockedShare(tx, id);
      if (share.level === 'co_owner') {
        throw new ValidationError('Co-owners always see loan and insurance details');
      }
      if (share.sharedWithId === user.id) {
        throw new ForbiddenError("You can't change your own access");
      }
      refuseUnheld([...FINANCIAL_READS], holdsOn(c, share.vehicleId));
      const change = {
        share,
        show,
        actorId: user.id,
        ownerId: await vehicleOwnerId(tx, share.vehicleId),
      };
      await (share.status === 'pending'
        ? setInvitationFinancials(tx, change)
        : setMemberFinancials(tx, change));
    });
    const saved = await repos().vehicleShares.findById(id);
    const view = saved ? await withFinancials(toOwnerView(saved)) : null;
    return c.json({
      success: true,
      data: {
        show,
        showsFinancials: view?.showsFinancials ?? show,
        financialsViaRole: view?.financialsViaRole ?? false,
      },
    });
  }
);

routes.post(
  '/:id/resend',
  inviteLimiter,
  zValidator('param', commonSchemas.idParam),
  authorize(fromShare),
  async (c) => {
    const { id } = c.req.valid('param');
    const share = await repos().vehicleShares.findById(id);
    if (!share) throw new NotFoundError('Share');
    if (share.sharedWithId === c.get('user').id) {
      throw new ForbiddenError('Only the people who manage sharing can send this again');
    }
    if (share.status !== 'pending') {
      throw new ConflictError('Only a pending invitation can be sent again');
    }
    refuseUnheldLevel(c, share.vehicleId, share.level);
    const ownerId = await vehicleOwnerId(appContext().asyncDb, share.vehicleId);
    if (!ownerId) throw new NotFoundError('Share');
    refuseCoOwnerUnlessOwner(c, ownerId, [share.level]);
    if (isExpiredInvite(share)) {
      refuseOverOpenInvites(await repos().vehicleShares.countOpenInvites(share.vehicleId));
    }
    const pushes: PendingPush[] = [];
    const renewed = await renewInvite(id, { ownerId }, pushes);
    sendPushes(pushes);
    return c.json({
      success: true,
      data: withoutShareOwner(c, toOwnerView(renewed), ownerId),
      message: 'Invitation sent again',
    });
  }
);

routes.get('/notifications', authorize(ownAccount), async (c) => {
  const data = await listShareNotifications(appContext().asyncDb, c.get('user').id);
  return c.json({ success: true, data });
});

routes.put('/notifications/read', authorize(ownAccount), async (c) => {
  await markShareNotificationsRead(appContext().asyncDb, c.get('user').id);
  return c.json({ success: true, message: 'Notifications marked as read' });
});

routes.put(
  '/notifications/:id/read',
  zValidator('param', commonSchemas.idParam),
  authorize(ownAccount),
  async (c) => {
    const { id } = c.req.valid('param');
    await markShareNotificationsRead(appContext().asyncDb, c.get('user').id, id);
    return c.json({ success: true, message: 'Notification marked as read' });
  }
);

routes.get('/received', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const shares = await repos().vehicleShares.findReceivedByUser(user.id);
  const response: ApiResponse<ReceivedShare[]> = {
    success: true,
    data: shares.map((share) => withoutShareOwner(c, share, null)),
    message: `Found ${shares.length} share${shares.length !== 1 ? 's' : ''}`,
  };
  return c.json(response);
});

routes.post(
  '/:id/accept',
  zValidator('param', commonSchemas.idParam),
  authorize(ownAccount),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');

    const share = await repos().vehicleShares.findByIdAndSharedWith(id, user.id);
    if (!share) {
      throw new NotFoundError('Share');
    }
    if (share.status !== 'pending') {
      throw new ConflictError('This invitation is no longer pending');
    }
    const expired = new ConflictError(
      'This invitation has expired. Ask the owner to send it again.'
    );
    if (isExpiredInvite(share)) throw expired;

    const pushes: PendingPush[] = [];
    const updated = await transitionShare(
      id,
      ['pending'],
      { status: 'accepted', expiresAt: null, financialsShownBy: null },
      {
        check: async (_, before) => {
          if (isExpiredInvite(before)) throw expired;
        },
        afterwards: async (tx, before, row) => {
          const ownerId = await vehicleOwnerId(tx, row.vehicleId);
          if (!ownerId) throw new NotFoundError('Share');
          await endVehicleMembership(tx, row.vehicleId, user.id);
          await grantShareRole(tx, {
            vehicleId: row.vehicleId,
            sharedWithId: user.id,
            level: row.level,
            grantedBy: ownerId,
          });
          const shownBy = before.financialsShownBy;
          if (
            shownBy &&
            row.level !== 'co_owner' &&
            (await stillShowsFinancials(tx, row, shownBy, ownerId))
          ) {
            const member = { vehicleId: row.vehicleId, userId: user.id };
            await setShownFinancials(tx, { ...member, setBy: shownBy }, true);
          }
          if (await carShareEnabled(tx, row.vehicleId)) {
            await ensureMemberDriver(tx, row.vehicleId, user.id);
          }
          await settleInvitationNotices(tx, user.id, row.vehicleId);
          pushes.push(
            await recordShareEvent(tx, {
              userId: ownerId,
              vehicleId: row.vehicleId,
              kind: 'accepted',
              personId: user.id,
              level: row.level,
            })
          );
        },
      }
    );
    sendPushes(pushes);
    return c.json({
      success: true,
      data: withoutShareOwner(c, withoutShownBy(updated), null),
      message: 'Invitation accepted',
    });
  }
);

routes.post(
  '/:id/decline',
  zValidator('param', commonSchemas.idParam),
  authorize(ownAccount),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');

    const share = await repos().vehicleShares.findByIdAndSharedWith(id, user.id);
    if (!share) {
      throw new NotFoundError('Share');
    }
    if (share.status !== 'pending' && share.status !== 'accepted') {
      throw new ConflictError('This share is no longer active');
    }

    await transitionShare(
      id,
      ACTIVE_SHARE_STATUSES,
      { status: 'declined' },
      {
        afterwards: async (tx, before) => {
          if (before.status === 'accepted')
            await endVehicleMembership(tx, before.vehicleId, user.id);
          await settleInvitationNotices(tx, user.id, before.vehicleId);
        },
      }
    );
    return c.json({ success: true, message: 'Share declined' });
  }
);

export { routes };
