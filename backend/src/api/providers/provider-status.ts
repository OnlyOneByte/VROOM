import { and, eq, ne, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { userProviders } from '../../db/schema';
import { isSyncError, SyncErrorCode, ValidationError } from '../../errors';
import { AdminOnlyTargetError, EndpointNotAllowedError } from '../../utils/outbound-url';
import {
  credentialFailureOf,
  isProviderBusy,
  ProviderConfigError,
} from './domains/storage/storage-provider';
import {
  type ProviderRow,
  UnreadableCredentialsError,
  UnsupportedProviderError,
} from './instantiate';
import { kindRegistryFor } from './registries';

export type HealthCode =
  | 'auth'
  | 'permission'
  | 'unreachable'
  | 'busy'
  | 'config'
  | 'endpoint'
  | 'admin_only';

export interface HealthResult {
  ok: boolean;
  code?: HealthCode;
  message: string;
}

export const FAILURES_BEFORE_ERROR = 3;

export async function recordProviderHealth(
  providerId: string,
  result: HealthResult,
  options: { synced?: boolean } = {}
): Promise<void> {
  const now = new Date();
  const notTurnedOff = and(eq(userProviders.id, providerId), ne(userProviders.status, 'disabled'));
  if (result.ok) {
    await appContext()
      .asyncDb.update(userProviders)
      .set({
        status: 'active',
        lastErrorCode: null,
        failureCount: 0,
        lastCheckedAt: now,
        ...(options.synced && { lastSyncAt: now }),
      })
      .where(notTurnedOff);
    return;
  }
  const code = result.code ?? 'unreachable';
  const failures = sql`${userProviders.failureCount} + 1`;
  const status =
    code === 'auth' || code === 'permission'
      ? sql`'needs_reauth'`
      : code === 'admin_only'
        ? sql`'error'`
        : sql`CASE WHEN ${userProviders.status} = 'needs_reauth' THEN 'needs_reauth' WHEN ${failures} >= ${FAILURES_BEFORE_ERROR} THEN 'error' ELSE ${userProviders.status} END`;
  await appContext()
    .asyncDb.update(userProviders)
    .set({ status, lastErrorCode: code, failureCount: failures, lastCheckedAt: now })
    .where(notTurnedOff);
}

const HEALTH_MESSAGES: Record<HealthCode, string> = {
  auth: "The saved sign-in or key wasn't accepted. Reconnect the provider.",
  permission:
    "The provider is connected but isn't allowed to do this. Reconnect it and grant access.",
  unreachable: "Couldn't reach the provider. Check its address and your network, then test again.",
  busy: 'The provider is busy or limiting requests right now. Wait a few minutes, then test again.',
  config: 'The provider settings are incomplete or invalid. Edit them, then test again.',
  endpoint:
    "This server only lets providers reach public https:// addresses. Change the provider's address, then test again.",
  admin_only: 'Private network targets need an admin; sign in again as the listed admin.',
};

export function healthFailure(code: HealthCode): HealthResult {
  return { ok: false, code, message: HEALTH_MESSAGES[code] };
}

export function healthCodeOf(error: unknown): HealthCode {
  const credentialFailure = credentialFailureOf(error);
  if (credentialFailure) {
    return credentialFailure.code === SyncErrorCode.PERMISSION_DENIED ? 'permission' : 'auth';
  }
  if (error instanceof UnreadableCredentialsError) return 'auth';
  if (isProviderBusy(error)) return 'busy';
  if (isSyncError(error)) return 'unreachable';
  if (error instanceof AdminOnlyTargetError) return 'admin_only';
  if (error instanceof EndpointNotAllowedError) return 'endpoint';
  if (error instanceof ValidationError || error instanceof ProviderConfigError) return 'config';
  const message = error instanceof Error ? error.message : '';
  if (/HTTP 401\b/.test(message)) return 'auth';
  if (/HTTP 403\b/.test(message)) return 'permission';
  if (/HTTP (400|404|422)\b/.test(message)) return 'config';
  return 'unreachable';
}

async function runCheck(row: ProviderRow): Promise<HealthResult> {
  const healthCheck = kindRegistryFor(row.domain)?.healthCheck;
  if (!healthCheck) return healthFailure('config');
  let verdict: Awaited<ReturnType<typeof healthCheck.run>>;
  try {
    verdict = await healthCheck.run(row);
  } catch (error) {
    if (error instanceof UnsupportedProviderError && healthCheck.unsupportedTypeFails) {
      return healthFailure('config');
    }
    throw error;
  }
  return verdict === 'connected' ? { ok: true, message: 'Connected' } : healthFailure(verdict);
}

export async function checkProviderHealth(row: ProviderRow): Promise<HealthResult> {
  try {
    return await runCheck(row);
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    if (error instanceof ProviderConfigError) {
      return { ok: false, code: 'config', message: error.message };
    }
    return healthFailure(healthCodeOf(error));
  }
}
