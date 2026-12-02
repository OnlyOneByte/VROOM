import { routes } from '#lib/routes.ts';
import { can, type PackedRules } from '#lib/utils/permissions.ts';

export const ADMIN_TABS = [
	{ name: 'Users', href: routes.adminUsers, permissions: ['server.users.read'] },
	{ name: 'Roles', href: routes.adminRoles, permissions: ['server.roles.manage'] },
	{
		name: 'Server settings',
		href: routes.adminSettings,
		permissions: ['server.signup.manage', 'server.settings.read']
	},
	{ name: 'Audit log', href: routes.adminAudit, permissions: ['server.audit.read'] },
	{ name: 'Health', href: routes.adminHealth, permissions: ['server.health.read'] }
] as const;

export type AdminTab = (typeof ADMIN_TABS)[number];

export function canAny(rules: PackedRules, permissions: readonly string[]): boolean {
	return permissions.some(permission => can(rules, permission));
}

export function adminTabs(rules: PackedRules): AdminTab[] {
	return ADMIN_TABS.filter(tab => canAny(rules, tab.permissions));
}

export function hasAdminAccess(rules: PackedRules): boolean {
	return adminTabs(rules).length > 0;
}
