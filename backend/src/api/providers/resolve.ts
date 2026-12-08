import { and, asc, eq, ne } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { firstRow } from '../../db/first-row';
import { type UserProvider, userPreferences, userProviders } from '../../db/schema';
import { NoProviderError } from '../../errors';
import { builtinVisionRow, LOCAL_OCR_PROVIDER_ID, localOcrEnabled } from './domains/vlm/registry';
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  type DefaultProviderCapability,
  PROVIDER_KINDS,
} from './kinds';

export const CAPABILITY_DOMAIN = Object.fromEntries(
  DEFAULT_PROVIDER_CAPABILITIES.map((capability) => [capability, PROVIDER_KINDS[capability].domain])
) as Record<DefaultProviderCapability, string>;

export async function resolveProvider(
  userId: string,
  capability: DefaultProviderCapability
): Promise<UserProvider> {
  const rows = await appContext()
    .asyncDb.select()
    .from(userProviders)
    .where(
      and(
        eq(userProviders.userId, userId),
        eq(userProviders.domain, CAPABILITY_DOMAIN[capability]),
        ne(userProviders.status, 'disabled')
      )
    )
    .orderBy(asc(userProviders.createdAt), asc(userProviders.id));
  const prefs = await appContext()
    .asyncDb.select({ providerDefaults: userPreferences.providerDefaults })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId))
    .then(firstRow);
  const defaultId = prefs?.providerDefaults?.[capability];
  const builtin = capability === 'ai.vision' && localOcrEnabled();
  if (builtin && defaultId === LOCAL_OCR_PROVIDER_ID) return builtinVisionRow(userId);
  const chosen = rows.find((row) => row.id === defaultId) ?? rows[0];
  if (chosen) return chosen;
  if (builtin) return builtinVisionRow(userId);
  throw new NoProviderError(capability, PROVIDER_KINDS[capability].noProviderMessage);
}
