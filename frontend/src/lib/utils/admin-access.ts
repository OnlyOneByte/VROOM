import { routes } from '#lib/routes.ts';
import { can, type PackedRules } from '#lib/utils/permissions.ts';

export const ADMIN_TABS = [
	{ name: 'Users', href: routes.adminUsers, permission: 'server.users.read' },
	{ name: 'Roles', href: routes.adminRoles, permission: 'server.roles.manage' },
	{ name: 'Server settings', href: routes.adminSettings, permission: 'server.signup.manage' },
	{ name: 'Audit log', href: routes.adminAudit, permission: 'server.audit.read' },
	{ name: 'Health', href: routes.adminHealth, permission: 'server.health.read' }
] as const;

export type AdminTab = (typeof ADMIN_TABS)[number];

export function adminTabs(rules: PackedRules): AdminTab[] {
	return ADMIN_TABS.filter(tab => can(rules, tab.permission));
}

export function hasAdminAccess(rules: PackedRules): boolean {
	return adminTabs(rules).length > 0;
}
