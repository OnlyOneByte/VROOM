import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { CONFIG } from '../../config';
import { requireAuth } from '../../middleware';
import { authorize, serverResource } from '../../permissions/authorize';
import { requestResolver } from '../../permissions/grants';
import { extractErrorMessage } from '../../utils/error-handling';
import { logger } from '../../utils/logger';
import { PRIVATE_NETWORK_PERMISSION, useStoredPrivateAllowlist } from '../../utils/outbound-url';
import { zValidator } from '../../utils/validation';
import { recordAudit } from '../audit/audit-log';
import { prepareDemoGarage } from '../auth/demo';
import { startCommunityStatsJob, stopCommunityStatsJob } from '../community/aggregator';
import {
  privateNetworkView,
  rememberServerFeatures,
  type ServerFeatureChange,
  savePrivateAllowlist,
  saveServerFeatures,
  serverFeatures,
} from './server-features';

type EnvState = 'set' | 'not_set' | 'on' | 'off';

const isSet = (value: unknown): EnvState => {
  if (Array.isArray(value)) return value.length > 0 ? 'set' : 'not_set';
  return typeof value === 'string' && value.trim() !== '' ? 'set' : 'not_set';
};
const isOn = (value: boolean): EnvState => (value ? 'on' : 'off');

export function environmentStates(): { name: string; state: EnvState }[] {
  return [
    {
      name: 'PROVIDER_ENCRYPTION_KEY',
      state:
        isSet(CONFIG.encryption.providerKey) === 'set' ||
        isSet(CONFIG.encryption.providerKeys) === 'set'
          ? 'set'
          : 'not_set',
    },
    { name: 'ADMIN_EMAILS', state: isSet(CONFIG.adminEmails) },
    { name: 'SIGNUP_MODE', state: isSet(CONFIG.signup.mode) },
    { name: 'SIGNUP_ALLOWED_DOMAINS', state: isSet(CONFIG.signup.allowedDomains) },
    { name: 'FRONTEND_URL', state: isSet(process.env.FRONTEND_URL) },
    { name: 'TRUSTED_PROXY_IPS', state: isSet(CONFIG.rateLimit.trustedProxyIps) },
    { name: 'DISABLE_RATE_LIMIT', state: isOn(!CONFIG.disableRateLimit) },
    { name: 'DEMO_MODE', state: CONFIG.demo.locked ? isOn(CONFIG.demo.enabled) : 'not_set' },
    {
      name: 'COMMUNITY_STATS',
      state: CONFIG.communityStats.modeLocked
        ? isOn(CONFIG.communityStats.mode !== 'off')
        : 'not_set',
    },
    { name: 'PRIVATE_PROVIDER_ENDPOINTS', state: isSet(CONFIG.privateProviderEndpoints.allow) },
    {
      name: 'BLOCK_PRIVATE_PROVIDER_ENDPOINTS',
      state: isOn(CONFIG.privateProviderEndpoints.block),
    },
    { name: 'VAPID_PUBLIC_KEY', state: isOn(CONFIG.push.enabled) },
    { name: 'LOCAL_OCR', state: isOn(CONFIG.localOcr.enabled) },
  ];
}

const changeSchema = z
  .object({
    communityStats: z.enum(['off', 'local']).optional(),
    demoGarage: z.boolean().optional(),
  })
  .strict()
  .refine((change) => Object.keys(change).length > 0, 'Send at least one setting to change');

const PRIVATE_ENTRY = /^[^\s,]{1,253}$/;

const privateNetworkSchema = z
  .object({
    entries: z
      .array(z.string().trim().toLowerCase().regex(PRIVATE_ENTRY, 'Write one address per entry'))
      .min(1, 'Add at least one address, or follow the environment instead')
      .max(100)
      .nullable(),
  })
  .strict();

function settingsView(c: Context) {
  const showEntries = requestResolver(c).can(PRIVATE_NETWORK_PERMISSION, { kind: 'server' }).allow;
  return {
    environment: environmentStates(),
    features: serverFeatures(),
    privateNetwork: privateNetworkView(showEntries),
  };
}

function applyAtRuntime(applied: ServerFeatureChange): void {
  if (applied.communityStats === 'off') stopCommunityStatsJob();
  if (applied.communityStats === 'local') {
    startCommunityStatsJob().catch((error) => {
      logger.error('Failed to start the community stats job', {
        message: extractErrorMessage(error),
      });
    });
  }
  if (applied.demoGarage !== undefined) {
    prepareDemoGarage().catch((error) => {
      logger.error('Failed to prepare the demo garage', { message: extractErrorMessage(error) });
    });
  }
}

export const adminServerSettingsRoutes = new Hono();
adminServerSettingsRoutes.use('*', requireAuth);

adminServerSettingsRoutes.get('/server-settings', authorize(serverResource), (c) =>
  c.json({ success: true, data: settingsView(c) })
);

adminServerSettingsRoutes.put(
  '/server-settings/private-network',
  authorize(serverResource),
  zValidator('json', privateNetworkSchema),
  async (c) => {
    const actorId = c.get('user').id;
    const { entries } = c.req.valid('json');
    const { changed } = await appContext().asyncDb.transaction(async (tx) => {
      const saved = await savePrivateAllowlist(tx, entries, actorId);
      if (saved.changed) {
        await recordAudit(tx, {
          action: 'server.private_network_changed',
          actorUserId: actorId,
          targetType: 'server',
          targetId: null,
          details: { entryCount: entries?.length ?? 0, followsEnvironment: entries === null },
        });
      }
      return saved;
    });
    if (changed) useStoredPrivateAllowlist(entries);
    return c.json({ success: true, data: settingsView(c) });
  }
);

adminServerSettingsRoutes.put(
  '/server-settings',
  authorize(serverResource),
  zValidator('json', changeSchema),
  async (c) => {
    const actorId = c.get('user').id;
    const applied = await appContext().asyncDb.transaction(async (tx) => {
      const saved = await saveServerFeatures(tx, c.req.valid('json'), actorId);
      if (Object.keys(saved).length > 0) {
        await recordAudit(tx, {
          action: 'server.features_changed',
          actorUserId: actorId,
          targetType: 'server',
          targetId: null,
          details: saved,
        });
      }
      return saved;
    });
    rememberServerFeatures(applied);
    applyAtRuntime(applied);
    return c.json({ success: true, data: settingsView(c) });
  }
);
