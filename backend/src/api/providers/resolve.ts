import { and, asc, eq, ne, or, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import {
  serverAiUsage,
  type UserProvider,
  userPreferences,
  userProviders,
  users,
} from '../../db/schema';
import { NoProviderError, ServerAiLimitError } from '../../errors';
import { logger } from '../../utils/logger';
import { serverAi, serverAiProviderId } from '../admin/server-features';
import { builtinVisionRow, LOCAL_OCR_PROVIDER_ID, localOcrEnabled } from './domains/vlm/registry';
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  type DefaultProviderCapability,
  PROVIDER_KINDS,
} from './kinds';

export const CAPABILITY_DOMAIN = Object.fromEntries(
  DEFAULT_PROVIDER_CAPABILITIES.map((capability) => [capability, PROVIDER_KINDS[capability].domain])
) as Record<DefaultProviderCapability, string>;

export function usageMonth(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

function usedThisMonth(userId: string, month: string) {
  return sql<number>`(select ${serverAiUsage.requests} from ${serverAiUsage} where ${serverAiUsage.userId} = ${userId} and ${serverAiUsage.month} = ${month})`.mapWith(
    Number
  );
}

const inFlight = new Set<Promise<void>>();

export async function serverAiCountsSettled(): Promise<void> {
  await Promise.all(inFlight);
}

function countServerAiRequest(userId: string, month: string): void {
  const write = appContext()
    .asyncDb.insert(serverAiUsage)
    .values({ userId, month, requests: 1 })
    .onConflictDoUpdate({
      target: [serverAiUsage.userId, serverAiUsage.month],
      set: { requests: sql`${serverAiUsage.requests} + 1` },
    })
    .then(() => undefined)
    .catch((error: unknown) => {
      logger.error('Server AI usage count failed', { error });
    });
  inFlight.add(write);
  void write.finally(() => inFlight.delete(write));
}

function offered(id: string | null, domain: 'llm' | 'vlm') {
  if (!id) return sql<boolean>`false`;
  return sql<boolean>`exists (select 1 from ${userProviders} where ${userProviders.id} = ${id} and ${userProviders.domain} = ${domain} and ${userProviders.status} <> 'disabled')`.mapWith(
    Boolean
  );
}

export async function serverAiStatusOf(
  userId: string
): Promise<{ llm: boolean; vision: boolean; used: number }> {
  const llmId = serverAiProviderId('llm');
  const visionId = serverAiProviderId('vlm');
  if (!llmId && !visionId) return { llm: false, vision: false, used: 0 };
  const rows = await appContext()
    .asyncDb.select({
      llm: offered(llmId, 'llm'),
      vision: offered(visionId, 'vlm'),
      used: usedThisMonth(userId, usageMonth()),
    })
    .from(users)
    .where(eq(users.id, userId));
  const row = rows[0];
  return { llm: !!row?.llm, vision: !!row?.vision, used: row?.used ?? 0 };
}

interface ResolveOptions {
  serverFallback?: boolean;
}

interface Candidates {
  own: UserProvider[];
  server: UserProvider | null;
  defaultId: string | null | undefined;
  used: number;
}

async function candidates(
  userId: string,
  capability: DefaultProviderCapability,
  serverId: string | null,
  month: string
): Promise<Candidates> {
  const domain = CAPABILITY_DOMAIN[capability];
  const reach = serverId
    ? or(eq(userProviders.userId, users.id), eq(userProviders.id, serverId))
    : eq(userProviders.userId, users.id);
  const rows = await appContext()
    .asyncDb.select({
      provider: userProviders,
      defaults: sql<
        typeof userPreferences.$inferSelect.providerDefaults
      >`(select ${userPreferences.providerDefaults} from ${userPreferences} where ${userPreferences.userId} = ${users.id})`.mapWith(
        userPreferences.providerDefaults
      ),
      used: usedThisMonth(userId, month),
    })
    .from(users)
    .leftJoin(
      userProviders,
      and(reach, eq(userProviders.domain, domain), ne(userProviders.status, 'disabled'))
    )
    .where(eq(users.id, userId))
    .orderBy(asc(userProviders.createdAt), asc(userProviders.id));
  return {
    own: rows.flatMap((row) => (row.provider?.userId === userId ? [row.provider] : [])),
    server: rows.find((row) => row.provider?.id === serverId)?.provider ?? null,
    defaultId: rows[0]?.defaults?.[capability],
    used: rows[0]?.used ?? 0,
  };
}

export async function resolveProvider(
  userId: string,
  capability: DefaultProviderCapability,
  { serverFallback = true }: ResolveOptions = {}
): Promise<UserProvider> {
  const domain = CAPABILITY_DOMAIN[capability];
  const serverId =
    serverFallback && (domain === 'llm' || domain === 'vlm') ? serverAiProviderId(domain) : null;
  const month = usageMonth();
  const { own, server, defaultId, used } = await candidates(userId, capability, serverId, month);
  const builtin = capability === 'ai.vision' && localOcrEnabled();
  if (builtin && defaultId === LOCAL_OCR_PROVIDER_ID) return builtinVisionRow(userId);
  const chosen = own.find((row) => row.id === defaultId) ?? own[0];
  if (chosen) return chosen;
  const { monthlyCap } = serverAi();
  if (server && used < monthlyCap) {
    countServerAiRequest(userId, month);
    return server;
  }
  if (builtin) return builtinVisionRow(userId);
  if (server) throw new ServerAiLimitError(capability, monthlyCap);
  throw new NoProviderError(capability, PROVIDER_KINDS[capability].noProviderMessage);
}
