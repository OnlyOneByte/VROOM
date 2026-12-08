import { and, eq, ne, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { type UserProvider, userProviders } from '../../db/schema';
import { isSyncError, SyncErrorCode, ValidationError } from '../../errors';
import { decrypt, secretContextOf } from '../../utils/encryption';
import { AdminOnlyTargetError, EndpointNotAllowedError } from '../../utils/outbound-url';
import { getGeoProvider } from './domains/geo/registry';
import { LLM_PROVIDERS } from './domains/llm/registry';
import { modelProviderDescriptor, resolveModelSettings } from './domains/model/model-registry';
import { getStorageProviderRegistry } from './domains/storage/registry';
import {
  credentialFailureOf,
  isProviderBusy,
  ProviderConfigError,
} from './domains/storage/storage-provider';
import { VISION_PROVIDERS } from './domains/vlm/registry';
import type { ProviderDomain } from './kinds';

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

const HEALTH_CHECK_POINT = { latE6: 51_477_900, lngE6: -1_500 };
export const HEALTH_CHECK_IMAGE = {
  data: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PMQ0AAAwDoPo33UrYvQQckD4XAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYHLAMpT0sIcNbcEAAAAAElFTkSuQmCC',
    'base64'
  ),
  mimeType: 'image/png',
};

const HEALTH_CHECKS: Record<ProviderDomain, (row: UserProvider) => Promise<HealthResult>> = {
  storage: checkStorage,
  auth: async () => healthFailure('config'),
  llm: checkAssistant,
  vlm: checkVision,
  geo: checkGeo,
};

function runCheck(row: UserProvider): Promise<HealthResult> {
  const check = Object.hasOwn(HEALTH_CHECKS, row.domain)
    ? HEALTH_CHECKS[row.domain as ProviderDomain]
    : undefined;
  return check ? check(row) : Promise.resolve(healthFailure('config'));
}

async function checkStorage(row: UserProvider): Promise<HealthResult> {
  const healthy = await (
    await getStorageProviderRegistry().createProviderInstance(row)
  ).healthCheck();
  return healthy ? { ok: true, message: 'Connected' } : healthFailure('unreachable');
}

async function checkGeo(row: UserProvider): Promise<HealthResult> {
  const { provider } = await getGeoProvider(row);
  await provider.reverse({ ...HEALTH_CHECK_POINT, lang: 'en', limit: 1 });
  return { ok: true, message: 'Connected' };
}

const connectedIf = (answered: boolean): HealthResult =>
  answered ? { ok: true, message: 'Connected' } : healthFailure('config');

async function checkVision(row: UserProvider): Promise<HealthResult> {
  const settings = await resolveModelSettings(row, 'VLM');
  const descriptor = modelProviderDescriptor(VISION_PROVIDERS, row.providerType);
  if (!descriptor) return healthFailure('config');
  const raw = await descriptor.create(settings).extractReceipt(HEALTH_CHECK_IMAGE);
  return connectedIf(typeof raw === 'string' ? raw.trim() !== '' : Object.keys(raw).length > 0);
}

async function checkAssistant(row: UserProvider): Promise<HealthResult> {
  const settings = await resolveModelSettings(row, 'LLM');
  const descriptor = modelProviderDescriptor(LLM_PROVIDERS, row.providerType);
  if (!descriptor) return healthFailure('config');
  const reply = await descriptor
    .create(settings)
    .chat({ messages: [{ role: 'user', content: 'Reply with OK.' }], tools: [] });
  return connectedIf((reply.text ?? '').trim() !== '' || (reply.toolCalls?.length ?? 0) > 0);
}

export async function checkProviderHealth(row: UserProvider): Promise<HealthResult> {
  if (row.credentials !== '') {
    try {
      decrypt(row.credentials, secretContextOf(row));
    } catch {
      return healthFailure('auth');
    }
  }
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
