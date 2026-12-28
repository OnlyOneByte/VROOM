import { and, desc, eq, gt, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { CONFIG } from '../../config';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
import { checkUnderKey, lockKey } from '../../db/row-locks';
import {
  roleAssignments,
  serverInvites,
  serverSettings,
  users,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import { ConflictError, NotFoundError } from '../../errors';
import { assignServerRole, builtInRoleId } from '../../permissions/grants';
import { recordAudit } from '../audit/audit-log';
import { DEMO_USER_ID } from '../auth/demo-account';
import { notExpired } from '../shares/repository';
import { isSignupMode, parseDomains, type SignupMode } from './policy';

const SETTINGS_ROW = 1;

export interface SignupSettings {
  mode: SignupMode;
  modeLocked: boolean;
  allowedDomains: string[];
  domainsLocked: boolean;
}

export async function signupSettings(db: AppHandle): Promise<SignupSettings> {
  const row = await db
    .select()
    .from(serverSettings)
    .where(eq(serverSettings.id, SETTINGS_ROW))
    .then(firstRow);
  const stored = row && isSignupMode(row.signupMode) ? row.signupMode : 'invite';
  const envDomains = CONFIG.signup.allowedDomains;
  return {
    mode: CONFIG.signup.mode ?? stored,
    modeLocked: CONFIG.signup.mode !== undefined,
    allowedDomains: parseDomains(envDomains ?? row?.allowedEmailDomains ?? ''),
    domainsLocked: envDomains !== undefined,
  };
}

async function ensureServerSettings(db: AppHandle): Promise<void> {
  await db.insert(serverSettings).values({ id: SETTINGS_ROW }).onConflictDoNothing();
}

export async function updateSignupSettings(
  tx: AppHandle,
  change: { mode?: SignupMode; allowedDomains?: string[] },
  actorId: string
): Promise<SignupSettings> {
  const current = await signupSettings(tx);
  if (change.mode !== undefined && current.modeLocked) {
    throw new ConflictError('The sign-up mode is set by SIGNUP_MODE on the server');
  }
  if (change.allowedDomains !== undefined && current.domainsLocked) {
    throw new ConflictError(
      'Allowed email domains are set by SIGNUP_ALLOWED_DOMAINS on the server'
    );
  }
  await ensureServerSettings(tx);
  await tx
    .update(serverSettings)
    .set({
      ...(change.mode !== undefined && { signupMode: change.mode }),
      ...(change.allowedDomains !== undefined && {
        allowedEmailDomains: parseDomains(change.allowedDomains.join(',')).join(','),
      }),
      updatedAt: new Date(),
      updatedBy: actorId,
    })
    .where(eq(serverSettings.id, SETTINGS_ROW));
  return signupSettings(tx);
}

async function hasRealAccounts(db: AppHandle): Promise<boolean> {
  const row = await db
    .select({ id: users.id })
    .from(users)
    .where(ne(users.id, DEMO_USER_ID))
    .limit(1)
    .then(firstRow);
  return row !== undefined;
}

let setupKnownDone = false;

export function forgetSetupDone(): void {
  setupKnownDone = false;
}

export async function setupPending(db: AppHandle): Promise<boolean> {
  if (setupKnownDone) return false;
  const row = await db
    .select({ setupCompletedAt: serverSettings.setupCompletedAt })
    .from(serverSettings)
    .where(eq(serverSettings.id, SETTINGS_ROW))
    .then(firstRow);
  setupKnownDone = Boolean(row?.setupCompletedAt);
  return !setupKnownDone;
}

export async function completeSetup(
  tx: AppHandle,
  mode: SignupMode,
  actorId: string
): Promise<SignupSettings> {
  await ensureServerSettings(tx);
  const claimed = await tx
    .update(serverSettings)
    .set({ setupCompletedAt: new Date() })
    .where(and(eq(serverSettings.id, SETTINGS_ROW), isNull(serverSettings.setupCompletedAt)))
    .returning({ id: serverSettings.id });
  if (claimed.length === 0) throw new ConflictError('This server is already set up');
  const current = await signupSettings(tx);
  const settings = current.modeLocked ? current : await updateSignupSettings(tx, { mode }, actorId);
  await recordAudit(tx, {
    action: 'server.setup_completed',
    actorUserId: actorId,
    targetType: 'server',
    details: { mode: settings.mode },
  });
  return settings;
}

export async function hasServerAdmin(db: AppHandle): Promise<boolean> {
  const row = await db
    .select({ id: roleAssignments.id })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.roleId, builtInRoleId('admin')),
        isNull(roleAssignments.scopeId),
        ne(roleAssignments.userId, DEMO_USER_ID)
      )
    )
    .limit(1)
    .then(firstRow);
  return row !== undefined;
}

const FIRST_ADMIN = 'first-admin';

export function becomesFirstAdmin(tx: AppHandle, email: string): Promise<boolean> {
  return checkUnderKey(tx, FIRST_ADMIN, () => wouldBeFirstAdmin(tx, email));
}

async function wouldBeFirstAdmin(tx: AppHandle, email: string): Promise<boolean> {
  if (await hasServerAdmin(tx)) return false;
  if (CONFIG.adminEmails.length > 0 && !(await awaitsListedAdmin(tx))) return false;
  const listed = CONFIG.adminEmails;
  return listed.length > 0 ? listed.includes(email.toLowerCase()) : !(await hasRealAccounts(tx));
}

export function recordFirstAdmin(
  tx: AppHandle,
  userId: string,
  via: 'sign_up' | 'startup' | 'sign_in'
): Promise<void> {
  return recordAudit(tx, {
    action: 'admin.first_assigned',
    actorUserId: null,
    actorKind: 'system',
    targetType: 'user',
    targetId: userId,
    details: { via },
  });
}

export async function markAdminAssigned(tx: AppHandle, now: Date = new Date()): Promise<void> {
  await ensureServerSettings(tx);
  await tx
    .update(serverSettings)
    .set({ adminAssignedAt: now })
    .where(and(eq(serverSettings.id, SETTINGS_ROW), isNull(serverSettings.adminAssignedAt)));
}

export async function ensureServerAdmin(tx: AppHandle): Promise<string | null> {
  await lockKey(tx, FIRST_ADMIN);
  const row = await tx
    .select()
    .from(serverSettings)
    .where(eq(serverSettings.id, SETTINGS_ROW))
    .then(firstRow);
  if (!row || row.adminAssignedAt) return null;
  if (await hasServerAdmin(tx)) {
    await markAdminAssigned(tx);
    return null;
  }
  const listed = CONFIG.adminEmails;
  if (listed.length > 0) return null;
  const candidate = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(ne(users.id, DEMO_USER_ID), isNull(users.disabledAt), isNull(users.pendingApprovalAt))
    )
    .orderBy(sql`${users.createdAt} IS NULL`, users.createdAt, users.id)
    .limit(1)
    .then(firstRow);
  if (!candidate) return null;
  await assignServerRole(tx, candidate.id, 'admin');
  await markAdminAssigned(tx);
  await recordFirstAdmin(tx, candidate.id, 'startup');
  return candidate.id;
}

export async function awaitsListedAdmin(db: AppHandle): Promise<boolean> {
  if (CONFIG.adminEmails.length === 0) return false;
  const settings = await db
    .select({ adminAssignedAt: serverSettings.adminAssignedAt })
    .from(serverSettings)
    .where(eq(serverSettings.id, SETTINGS_ROW))
    .then(firstRow);
  return !settings?.adminAssignedAt && !(await hasServerAdmin(db));
}

export async function confirmListedAdminOnSignIn(
  tx: AppHandle,
  userId: string,
  verifiedEmail: string
): Promise<boolean> {
  const email = verifiedEmail.toLowerCase();
  if (!CONFIG.adminEmails.includes(email) || userId === DEMO_USER_ID) return false;
  if (!(await checkUnderKey(tx, FIRST_ADMIN, () => awaitsListedAdmin(tx)))) return false;
  const account = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, userId),
        eq(users.email, email),
        isNull(users.disabledAt),
        isNull(users.pendingApprovalAt)
      )
    )
    .then(firstRow);
  if (!account) return false;
  await assignServerRole(tx, userId, 'admin');
  await markAdminAssigned(tx);
  await recordFirstAdmin(tx, userId, 'sign_in');
  return true;
}

export type InviteStatus = 'active' | 'used' | 'expired' | 'revoked';

export function inviteStatus(
  invite: Pick<typeof serverInvites.$inferSelect, 'usedAt' | 'revokedAt' | 'expiresAt'>,
  now: Date
): InviteStatus {
  if (invite.usedAt) return 'used';
  if (invite.revokedAt) return 'revoked';
  return invite.expiresAt <= now ? 'expired' : 'active';
}

export function activeInviteFor(db: AppHandle, email: string, now: Date) {
  return db
    .select()
    .from(serverInvites)
    .where(
      and(
        eq(serverInvites.email, email.toLowerCase()),
        isNull(serverInvites.usedAt),
        isNull(serverInvites.revokedAt),
        gt(serverInvites.expiresAt, now)
      )
    )
    .then(firstRow);
}

export async function createInvite(
  tx: AppHandle,
  input: { email: string; expiresInDays: number; createdBy: string },
  now: Date = new Date()
) {
  const email = input.email.trim().toLowerCase();
  await lockKey(tx, `server-invite:${email}`);
  if (await activeInviteFor(tx, email, now)) {
    throw new ConflictError('That email already has an open invite');
  }
  const [invite] = await tx
    .insert(serverInvites)
    .values({
      email,
      createdBy: input.createdBy,
      createdAt: now,
      expiresAt: new Date(now.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000),
    })
    .returning();
  if (!invite) throw new Error('Invite insert returned no row');
  return invite;
}

export function listInvites(db: AppHandle) {
  return db.select().from(serverInvites).orderBy(desc(serverInvites.createdAt));
}

export async function revokeInvite(tx: AppHandle, id: string, now: Date = new Date()) {
  const invite = await tx
    .select()
    .from(serverInvites)
    .where(eq(serverInvites.id, id))
    .then(firstRow);
  if (!invite) throw new NotFoundError('Invite');
  if (inviteStatus(invite, now) !== 'active') {
    throw new ConflictError('Only an open invite can be revoked');
  }
  const [revoked] = await tx
    .update(serverInvites)
    .set({ revokedAt: now })
    .where(
      and(eq(serverInvites.id, id), isNull(serverInvites.usedAt), isNull(serverInvites.revokedAt))
    )
    .returning();
  if (!revoked) throw new ConflictError('Only an open invite can be revoked');
  return revoked;
}

export async function consumeInvite(
  tx: AppHandle,
  id: string,
  userId: string,
  now: Date
): Promise<void> {
  const open = and(
    eq(serverInvites.id, id),
    isNull(serverInvites.usedAt),
    isNull(serverInvites.revokedAt)
  );
  const [used] = await tx
    .update(serverInvites)
    .set({ usedAt: now, usedBy: userId })
    .where(open)
    .returning({ id: serverInvites.id });
  if (!used) throw new ConflictError('This invite is no longer open');
}

export async function hasShareInvite(db: AppHandle, email: string): Promise<boolean> {
  const row = await db
    .select({ id: vehicleShares.id })
    .from(vehicleShares)
    .innerJoin(vehicles, eq(vehicles.id, vehicleShares.vehicleId))
    .innerJoin(users, eq(users.id, vehicles.userId))
    .where(
      and(
        eq(vehicleShares.invitedEmail, email.toLowerCase()),
        eq(vehicleShares.status, 'pending'),
        isNull(vehicleShares.sharedWithId),
        notExpired(),
        isNull(users.disabledAt),
        isNull(users.pendingApprovalAt),
        ne(users.id, DEMO_USER_ID)
      )
    )
    .limit(1)
    .then(firstRow);
  return row !== undefined;
}

export function pendingAccounts(db: AppHandle) {
  return db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      pendingSince: users.pendingApprovalAt,
    })
    .from(users)
    .where(and(ne(users.id, DEMO_USER_ID), isNotNull(users.pendingApprovalAt)))
    .orderBy(users.pendingApprovalAt);
}
