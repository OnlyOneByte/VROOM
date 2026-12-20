import { and, eq } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { lockKey } from '../../db/row-locks';
import { type UserProvider, userProviders } from '../../db/schema';
import { ConflictError } from '../../errors';
import { addStorageDefaults } from './storage-config';

type NewUserProvider = typeof userProviders.$inferInsert;

export function insertProvider(values: NewUserProvider): Promise<UserProvider> {
  const { userId, domain, providerType } = values;
  return appContext().asyncDb.transaction(async (tx) => {
    await lockKey(tx, `provider:${userId}:${domain}:${providerType}`);
    const existing = await tx
      .select({ config: userProviders.config })
      .from(userProviders)
      .where(
        and(
          eq(userProviders.userId, userId),
          eq(userProviders.domain, domain),
          eq(userProviders.providerType, providerType)
        )
      );
    const accountEmail = (values.config as Record<string, unknown> | null)?.accountEmail;
    const taken = existing.some(
      (p) => (p.config as Record<string, unknown> | null)?.accountEmail === accountEmail
    );
    if (typeof accountEmail === 'string' && accountEmail && taken) {
      throw new ConflictError(
        `A ${providerType} provider with this account (${accountEmail}) already exists.`
      );
    }
    const [row] = await tx.insert(userProviders).values(values).returning();
    if (!row) throw new Error('Provider insert returned no row');
    if (domain === 'storage') await addStorageDefaults(row);
    return row;
  });
}
