import type { AsyncHandle } from '../../db/async-sqlite';
import { auditEvents } from '../../db/schema';

const AUDIT_DETAIL_KEYS = {
  'signup.settings_changed': ['mode', 'allowedDomainCount'],
  'invite.created': ['expiresInDays'],
  'invite.revoked': [],
  'account.approved': [],
  'account.rejected': [],
  'account.disabled': [],
  'account.enabled': [],
  'role.created': ['permissionCount'],
  'role.deleted': [],
  'role.permissions_changed': ['added', 'removed'],
  'role.assigned': ['roleId'],
  'role.removed': ['roleId'],
  'override.set': ['permission', 'effect'],
  'override.cleared': ['permission'],
  'admin.first_assigned': ['via'],
  'admin.recovered': ['enabled', 'approved', 'promoted', 'clearedDenials'],
} as const;

export type AuditAction = keyof typeof AUDIT_DETAIL_KEYS;
export type AuditActorKind = 'user' | 'system' | 'recovery';
type DetailValue = string | number | boolean;

export interface AuditEntry {
  action: AuditAction;
  actorUserId: string | null;
  actorKind?: AuditActorKind;
  targetType?: 'user' | 'invite' | 'server' | 'role';
  targetId?: string | null;
  details?: Record<string, DetailValue | null | undefined>;
}

export const AUDIT_PAGE_SIZE = 50;

function allowedDetails(entry: AuditEntry): string | null {
  const kept: Record<string, DetailValue> = {};
  for (const key of AUDIT_DETAIL_KEYS[entry.action]) {
    const value = entry.details?.[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      kept[key] = value;
    }
  }
  return Object.keys(kept).length > 0 ? JSON.stringify(kept) : null;
}

export async function recordAudit(tx: AsyncHandle, entry: AuditEntry): Promise<void> {
  await tx.insert(auditEvents).values({
    occurredAt: Date.now(),
    actorUserId: entry.actorUserId,
    actorKind: entry.actorKind ?? (entry.actorUserId ? 'user' : 'system'),
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    details: allowedDetails(entry),
  });
}
