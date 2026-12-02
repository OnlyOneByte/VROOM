import { Hono } from 'hono';
import { CONFIG } from '../../config';
import { requireAuth } from '../../middleware';
import { authorize, serverResource } from '../../permissions/authorize';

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
    { name: 'DEMO_MODE', state: isOn(CONFIG.demo.enabled) },
    { name: 'COMMUNITY_STATS', state: isOn(CONFIG.communityStats.mode !== 'off') },
    { name: 'PRIVATE_PROVIDER_ENDPOINTS', state: isSet(CONFIG.privateProviderEndpoints.allow) },
    {
      name: 'BLOCK_PRIVATE_PROVIDER_ENDPOINTS',
      state: isOn(CONFIG.privateProviderEndpoints.block),
    },
    { name: 'VAPID_PUBLIC_KEY', state: isOn(CONFIG.push.enabled) },
    { name: 'LOCAL_OCR', state: isOn(CONFIG.localOcr.enabled) },
  ];
}

export const adminServerSettingsRoutes = new Hono();
adminServerSettingsRoutes.use('*', requireAuth);

adminServerSettingsRoutes.get('/server-settings', authorize(serverResource), (c) =>
  c.json({ success: true, data: { environment: environmentStates() } })
);
