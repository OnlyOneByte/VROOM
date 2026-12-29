import { CONFIG } from '../../config';

export const DEMO_SESSION_PREFIX = 'demo_';

export function demoSessionExpiresAt(sessionId: string): Date | null {
  if (!sessionId.startsWith(DEMO_SESSION_PREFIX)) return null;
  const issuedAt = Number(sessionId.slice(DEMO_SESSION_PREFIX.length).split('_')[0]);
  return new Date((Number.isFinite(issuedAt) ? issuedAt : 0) + CONFIG.demo.sessionDuration);
}
