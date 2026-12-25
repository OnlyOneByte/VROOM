import { and, eq, isNotNull } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { AppHandle } from '../../db/handle';
import { userProviders, users } from '../../db/schema';
import { isUniqueConstraintError } from '../../errors';
import { assignServerRole } from '../../permissions/grants';
import { logger } from '../../utils/logger';
import { attachPendingInvites } from '../shares/repository';
import { decideSignup } from '../signup/policy';
import {
  activeInviteFor,
  becomesFirstAdmin,
  consumeInvite,
  hasShareInvite,
  markAdminAssigned,
  recordFirstAdmin,
  signupSettings,
} from '../signup/store';
import { buildAuthProviderConfig } from './auth-provider-repository';

export async function attachPendingInvitesOnSignIn(userId: string): Promise<void> {
  const { asyncDb } = appContext();
  try {
    const [account] = await asyncDb
      .select({ email: users.email, pendingApprovalAt: users.pendingApprovalAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (account?.email && !account.pendingApprovalAt) {
      await attachPendingInvites(asyncDb, userId, account.email);
    }
  } catch (error) {
    logger.warn('Could not attach pending invites on sign-in', { userId, error });
  }
}

async function grantNewUserAccess(
  tx: AppHandle,
  user: { id: string; email: string },
  decision: Extract<ReturnType<typeof decideSignup>, { allow: true }>,
  invite: Awaited<ReturnType<typeof activeInviteFor>>,
  now: Date
): Promise<void> {
  if (decision.role !== 'pending') await assignServerRole(tx, user.id, 'member');
  if (decision.role === 'admin') {
    await assignServerRole(tx, user.id, 'admin');
    await markAdminAssigned(tx, now);
    await recordFirstAdmin(tx, user.id, 'sign_up');
    logger.info('First admin account created', { userId: user.id });
  }
  if (invite && decision.via === 'server_invite') await consumeInvite(tx, invite.id, user.id, now);
  if (decision.role === 'pending') return;
  try {
    await appContext().asyncDb.transaction((inner) =>
      attachPendingInvites(inner, user.id, user.email)
    );
  } catch (error) {
    logger.warn('Could not attach pending invites on signup', { userId: user.id, error });
  }
}

const signInKey = (providerType: string, providerAccountId: string) =>
  JSON.stringify([providerType, providerAccountId]);

export async function scheduledSignIns(): Promise<ReadonlySet<string>> {
  const links = await appContext()
    .asyncDb.select({
      providerType: userProviders.providerType,
      providerAccountId: userProviders.providerAccountId,
    })
    .from(users)
    .innerJoin(userProviders, eq(userProviders.userId, users.id))
    .where(and(isNotNull(users.deletionDueAt), eq(userProviders.domain, 'auth')));
  return new Set(
    links.flatMap(({ providerType, providerAccountId }) =>
      providerAccountId ? [signInKey(providerType, providerAccountId)] : []
    )
  );
}

export async function resolveNewUser(
  authProviderId: string,
  userInfo: { providerAccountId: string; email: string; displayName: string; avatarUrl?: string },
  scheduledBefore: ReadonlySet<string> = new Set()
): Promise<{ userId: string } | { redirect: string }> {
  if (scheduledBefore.has(signInKey(authProviderId, userInfo.providerAccountId))) {
    return { redirect: `${CONFIG.frontend.url}/auth?auth_error=invalid_state` };
  }
  const { asyncDb } = appContext();
  const email = userInfo.email.toLowerCase();
  const existingByEmail = await asyncDb.select().from(users).where(eq(users.email, email)).limit(1);

  if (existingByEmail.length > 0) {
    return { redirect: `${CONFIG.frontend.url}/auth?auth_error=email_exists` };
  }

  try {
    const result = await asyncDb.transaction(
      async (tx): Promise<{ userId: string } | { redirect: string }> => {
        const now = new Date();
        const firstAdmin = await becomesFirstAdmin(tx, email);
        const settings = await signupSettings(tx);
        const invite = await activeInviteFor(tx, email, now);
        const decision = decideSignup({
          email,
          firstAdmin,
          mode: settings.mode,
          allowedDomains: settings.allowedDomains,
          serverInvite: invite !== undefined,
          shareInvite: await hasShareInvite(tx, email),
        });
        if (!decision.allow) {
          logger.info('Sign-up refused', { reason: decision.reason, mode: settings.mode });
          return { redirect: `${CONFIG.frontend.url}/auth?auth_error=signup_${decision.reason}` };
        }
        const [newUser] = await tx
          .insert(users)
          .values({
            email,
            displayName: userInfo.displayName,
            pendingApprovalAt: decision.role === 'pending' ? now : null,
          })
          .returning();
        if (!newUser) throw new Error('User insert returned no row');
        await tx.insert(userProviders).values({
          userId: newUser.id,
          domain: 'auth',
          providerType: authProviderId,
          providerAccountId: userInfo.providerAccountId,
          displayName: userInfo.displayName,
          credentials: '',
          config: buildAuthProviderConfig(userInfo.email, userInfo.avatarUrl),
          status: 'active',
        });
        await grantNewUserAccess(tx, newUser, decision, invite, now);
        return { userId: newUser.id };
      },
      { mode: 'write' }
    );
    return result;
  } catch (txErr) {
    if (isUniqueConstraintError(txErr)) {
      const retryRow = await repos().authProviders.findByProviderIdentity(
        authProviderId,
        userInfo.providerAccountId
      );
      if (retryRow) {
        await attachPendingInvitesOnSignIn(retryRow.userId);
        return { userId: retryRow.userId };
      }
      return { redirect: `${CONFIG.frontend.url}/auth?auth_error=email_exists` };
    }
    throw txErr;
  }
}
