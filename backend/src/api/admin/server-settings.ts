import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { CONFIG } from '../../config';
import { requireAuth } from '../../middleware';
import { authorize, serverResource } from '../../permissions/authorize';
import { requestResolver } from '../../permissions/grants';
import { extractErrorMessage } from '../../utils/error-handling';
import { logger } from '../../utils/logger';
import { PRIVATE_NETWORK_PERMISSION } from '../../utils/outbound-url';
import { zValidator } from '../../utils/validation';
import { prepareDemoGarage } from '../auth/demo';
import { startCommunityStatsJob, stopCommunityStatsJob } from '../community/aggregator';
import {
  reconcileCollector,
  startCommunityCollectorJob,
  stopCommunityCollectorJob,
} from '../community/collector';
import {
  communityCollectorTarget,
  DEFAULT_SERVER_AI_MONTHLY_CAP,
  MAX_SERVER_AI_MONTHLY_CAP,
  privateNetworkView,
  type ServerFeatureChange,
  savePrivateAllowlist,
  saveServerAi,
  saveServerFeatures,
  serverAi,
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
    { name: 'SERVER_AI', state: isOn(CONFIG.serverAi.allowed) },
  ];
}

const changeSchema = z
  .object({
    communityStats: z.enum(['off', 'local']).optional(),
    communityCollector: z.boolean().optional(),
    communityCollectorUrl: z
      .string()
      .trim()
      .min(1)
      .max(CONFIG.communityStats.collector.urlMaxLength)
      .nullable()
      .optional(),
    demoGarage: z.boolean().optional(),
  })
  .strict()
  .refine((change) => Object.keys(change).length > 0, 'Send at least one setting to change');

const PRIVATE_ENTRY = /^[^\s,]{1,253}$/;

const privateNetworkSchema = z
  .object({
    entries: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(PRIVATE_ENTRY, 'Write one address per entry')
          .refine((entry) => entry !== 'allow', 'List addresses, or follow the environment instead')
      )
      .min(1, 'Add at least one address, or follow the environment instead')
      .max(100)
      .nullable(),
  })
  .strict();

const providerIdSchema = z.string().trim().min(1).max(64).nullable().optional();

const serverAiSchema = z
  .object({
    llmProviderId: providerIdSchema,
    visionProviderId: providerIdSchema,
    monthlyCap: z.number().int().min(1).max(MAX_SERVER_AI_MONTHLY_CAP).optional(),
  })
  .strict()
  .refine((change) => Object.keys(change).length > 0, 'Send at least one setting to change');

const SIGNUP_SETTINGS = new Set(['SIGNUP_MODE', 'SIGNUP_ALLOWED_DOMAINS']);

function settingsView(c: Context) {
  const resolver = requestResolver(c);
  const showEntries = [PRIVATE_NETWORK_PERMISSION, 'server.settings.write'].some(
    (permission) => resolver.can(permission, { kind: 'server' }).allow
  );
  const showSignup = resolver.can('server.signup.manage', { kind: 'server' }).allow;
  return {
    environment: environmentStates().filter((row) => showSignup || !SIGNUP_SETTINGS.has(row.name)),
    features: serverFeatures(),
    privateNetwork: privateNetworkView(showEntries),
    ai: { ...serverAi(), defaultMonthlyCap: DEFAULT_SERVER_AI_MONTHLY_CAP },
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
  const collectorChanged =
    applied.communityStats !== undefined ||
    applied.communityCollector !== undefined ||
    applied.communityCollectorUrl !== undefined;
  if (collectorChanged) applyCollectorChange();
}

function applyCollectorChange(): void {
  if (!communityCollectorTarget()) stopCommunityCollectorJob();
  reconcileCollector()
    .then(startCommunityCollectorJob)
    .catch((error) => {
      logger.error('Failed to update the community collector', {
        message: extractErrorMessage(error),
      });
    });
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
    await savePrivateAllowlist(appContext().asyncDb, entries, actorId);
    return c.json({ success: true, data: settingsView(c) });
  }
);

adminServerSettingsRoutes.put(
  '/server-settings/ai',
  authorize(serverResource),
  zValidator('json', serverAiSchema),
  async (c) => {
    const actorId = c.get('user').id;
    await saveServerAi(appContext().asyncDb, c.req.valid('json'), actorId);
    return c.json({ success: true, data: settingsView(c) });
  }
);

adminServerSettingsRoutes.put(
  '/server-settings',
  authorize(serverResource),
  zValidator('json', changeSchema),
  async (c) => {
    const actorId = c.get('user').id;
    const applied = await saveServerFeatures(appContext().asyncDb, c.req.valid('json'), actorId);
    applyAtRuntime(applied);
    return c.json({ success: true, data: settingsView(c) });
  }
);
