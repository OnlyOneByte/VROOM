import type { AppHandle } from '../../db/handle';
import { auditEvents } from '../../db/schema';

const AUDIT_DETAIL_KEYS = {
  'signup.settings_changed': ['mode', 'allowedDomainCount'],
  'invite.created': ['expiresInDays'],
  'invite.revoked': [],
  'account.approved': [],
  'account.rejected': [],
  'account.disabled': [],
  'account.enabled': [],
  'account.sessions_ended': ['count'],
  'account.deletion_scheduled': ['graceDays'],
  'account.shared_car_offered': [],
  'account.shared_car_deleted': [],
  'account.deleted': [],
  'account.photos_dropped': ['count'],
  'role.created': ['permissionCount', 'roleName'],
  'role.deleted': ['roleName'],
  'role.permissions_changed': ['added', 'removed', 'roleName'],
  'role.assigned': ['roleId', 'roleName'],
  'role.removed': ['roleId', 'roleName'],
  'override.set': ['permission', 'effect'],
  'override.cleared': ['permission'],
  'admin.first_assigned': ['via'],
  'server.setup_completed': ['mode'],
  'server.features_changed': [
    'communityStats',
    'demoGarage',
    'communityCollector',
    'communityCollectorUrlChanged',
  ],
  'server.private_network_changed': ['entryCount', 'followsEnvironment'],
  'server.ai_changed': ['llm', 'vision', 'monthlyCap'],
  'admin.recovered': ['enabled', 'approved', 'promoted', 'clearedDenials'],
} as const;

export type AuditAction = keyof typeof AUDIT_DETAIL_KEYS;

export const AUDIT_ACTIONS = Object.keys(AUDIT_DETAIL_KEYS) as AuditAction[];

export const AUDITED_ROUTES: Record<string, readonly AuditAction[]> = {
  'PUT /api/v1/admin/signup': ['signup.settings_changed'],
  'POST /api/v1/admin/setup': ['server.setup_completed'],
  'PUT /api/v1/admin/server-settings': ['server.features_changed'],
  'PUT /api/v1/admin/server-settings/private-network': ['server.private_network_changed'],
  'PUT /api/v1/admin/server-settings/ai': ['server.ai_changed'],
  'POST /api/v1/admin/invites': ['invite.created'],
  'DELETE /api/v1/admin/invites/:id': ['invite.revoked'],
  'POST /api/v1/admin/pending-accounts/:id/approve': ['account.approved'],
  'DELETE /api/v1/admin/pending-accounts/:id': ['account.rejected'],
  'POST /api/v1/admin/users/:id/disable': ['account.disabled'],
  'POST /api/v1/admin/users/:id/enable': ['account.enabled'],
  'POST /api/v1/admin/users/:id/sessions/end': ['account.sessions_ended'],
  'POST /api/v1/admin/users/:id/deletion': ['account.deletion_scheduled'],
  'POST /api/v1/admin/users/:id/deletion/cars/:vehicleId/hand-over': ['account.shared_car_offered'],
  'DELETE /api/v1/admin/users/:id/deletion/cars/:vehicleId': ['account.shared_car_deleted'],
  'POST /api/v1/roles': ['role.created'],
  'DELETE /api/v1/roles/:id': ['role.deleted'],
  'PUT /api/v1/roles/:id/permissions': ['role.permissions_changed'],
  'POST /api/v1/role-assignments': ['role.assigned'],
  'DELETE /api/v1/role-assignments': ['role.removed'],
  'PUT /api/v1/overrides': ['override.set'],
  'DELETE /api/v1/overrides': ['override.cleared'],
};

export const ACCOUNT_AUDITED_ROUTES: Record<string, readonly AuditAction[]> = {
  'POST /api/v1/auth/deletion': ['account.deletion_scheduled'],
};

export const UNAUDITED_ADMIN_WRITES: Record<string, string> = {
  'PATCH /api/v1/roles/:id': 'Only renames or recolours a role; what it grants is unchanged',
};

export const SYSTEM_AUDIT_ACTIONS: readonly AuditAction[] = [
  'admin.first_assigned',
  'admin.recovered',
  'account.deleted',
  'account.photos_dropped',
];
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

export function auditRow(entry: AuditEntry) {
  return {
    occurredAt: Date.now(),
    actorUserId: entry.actorUserId,
    actorKind: entry.actorKind ?? (entry.actorUserId ? 'user' : 'system'),
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    details: allowedDetails(entry),
  };
}

export async function recordAudit(tx: AppHandle, entry: AuditEntry): Promise<void> {
  await tx.insert(auditEvents).values(auditRow(entry));
}
