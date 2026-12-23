import { and, eq } from 'drizzle-orm';
import type { AppHandle } from '../../db/handle';
import { type UserProvider, userProviders, users } from '../../db/schema';
import { buildAuthProviderConfig } from './auth-provider-repository';

export async function ownedProviderType(
  db: AppHandle,
  providerId: string,
  userId: string
): Promise<string> {
  const row = await db
    .select({ providerType: userProviders.providerType })
    .from(userProviders)
    .where(and(eq(userProviders.id, providerId), eq(userProviders.userId, userId)))
    .limit(1);
  return row[0]?.providerType ?? '';
}

export async function loginEmail(db: AppHandle, userId: string): Promise<string | undefined> {
  const [current] = await db
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return current?.email;
}

export async function setDisplayName(
  db: AppHandle,
  userId: string,
  displayName: string
): Promise<void> {
  await db.update(users).set({ displayName, updatedAt: new Date() }).where(eq(users.id, userId));
}

export async function setEmailAndDisplayName(
  db: AppHandle,
  userId: string,
  email: string,
  displayName: string
): Promise<void> {
  await db
    .update(users)
    .set({ email, displayName, updatedAt: new Date() })
    .where(eq(users.id, userId));
}

export async function renameUser(db: AppHandle, userId: string, displayName: string) {
  const [updated] = await db
    .update(users)
    .set({ displayName, updatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning();
  return updated;
}

export async function signInAccount(db: AppHandle, userId: string) {
  const [account] = await db
    .select({ email: users.email, pendingApprovalAt: users.pendingApprovalAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return account;
}

export async function emailTaken(db: AppHandle, email: string): Promise<boolean> {
  const rows = await db.select().from(users).where(eq(users.email, email)).limit(1);
  return rows.length > 0;
}

export async function insertUser(
  tx: AppHandle,
  values: { email: string; displayName: string; pendingApprovalAt: Date | null }
) {
  const [newUser] = await tx.insert(users).values(values).returning();
  return newUser;
}

export async function insertAuthLink(
  tx: AppHandle,
  link: {
    userId: string;
    authProviderId: string;
    providerAccountId: string;
    displayName: string;
    email: string;
    avatarUrl?: string;
  }
): Promise<void> {
  await tx.insert(userProviders).values({
    userId: link.userId,
    domain: 'auth',
    providerType: link.authProviderId,
    providerAccountId: link.providerAccountId,
    displayName: link.displayName,
    credentials: '',
    config: buildAuthProviderConfig(link.email, link.avatarUrl),
    status: 'active',
  });
}

export async function accountStatus(db: AppHandle, userId: string) {
  const [row] = await db
    .select({ disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row;
}

export async function signInLink(
  tx: AppHandle,
  userId: string,
  signInMethod: string,
  providerAccountId: string
) {
  const [link] = await tx
    .select({ id: userProviders.id })
    .from(userProviders)
    .where(
      and(
        eq(userProviders.userId, userId),
        eq(userProviders.domain, 'auth'),
        eq(userProviders.providerType, signInMethod),
        eq(userProviders.providerAccountId, providerAccountId)
      )
    )
    .limit(1);
  return link;
}

export function authLinks(tx: AppHandle, userId: string) {
  return tx
    .select({ id: userProviders.id, providerType: userProviders.providerType })
    .from(userProviders)
    .where(and(eq(userProviders.userId, userId), eq(userProviders.domain, 'auth')));
}

export async function deleteAuthLink(tx: AppHandle, id: string, userId: string): Promise<void> {
  await tx
    .delete(userProviders)
    .where(
      and(
        eq(userProviders.id, id),
        eq(userProviders.userId, userId),
        eq(userProviders.domain, 'auth')
      )
    );
}

export async function findOwnedProvider(
  db: AppHandle,
  providerId: string,
  userId: string
): Promise<UserProvider | undefined> {
  const existing = await db
    .select()
    .from(userProviders)
    .where(and(eq(userProviders.id, providerId), eq(userProviders.userId, userId)))
    .limit(1);
  return existing[0];
}

export async function storeProviderCredentials(
  db: AppHandle,
  existing: UserProvider,
  credentials: string,
  config: Record<string, unknown>
): Promise<void> {
  await db
    .update(userProviders)
    .set({
      credentials,
      config,
      ...(existing.status !== 'disabled' && {
        status: 'active',
        lastErrorCode: null,
        failureCount: 0,
        lastCheckedAt: null,
      }),
      updatedAt: new Date(),
    })
    .where(eq(userProviders.id, existing.id));
}
