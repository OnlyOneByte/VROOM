import type { ServerAccount } from '#lib/services/admin-api.ts';

export type AccountFilter = 'all' | 'admins' | 'waiting' | 'disabled';

const METHOD_NAMES: Record<string, string> = { google: 'Google', github: 'GitHub', oidc: 'OIDC' };

export function signInLabel(account: ServerAccount): string {
	if (account.signInMethods.length === 0) return '—';
	return account.signInMethods.map(method => METHOD_NAMES[method] ?? method).join(', ');
}

export function vehiclesLabel(account: ServerAccount): string {
	if (account.status === 'waiting') return '—';
	const own = `${account.vehicleCount} own`;
	return account.sharedVehicleCount > 0 ? `${own} · ${account.sharedVehicleCount} shared` : own;
}

export function accountName(account: ServerAccount): string {
	return account.displayName?.trim() || account.email;
}

export function isAdmin(account: ServerAccount, adminRoleName: string): boolean {
	return account.roles.includes(adminRoleName);
}

export function matchesFilter(
	account: ServerAccount,
	filter: AccountFilter,
	adminRoleName: string
): boolean {
	if (filter === 'admins') return isAdmin(account, adminRoleName);
	if (filter === 'waiting') return account.status === 'waiting';
	if (filter === 'disabled') return account.status === 'disabled';
	return true;
}

export function matchesSearch(account: ServerAccount, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	return [account.displayName ?? '', account.email].some(text =>
		text.toLowerCase().includes(needle)
	);
}

export function filterCounts(
	accounts: ServerAccount[],
	adminRoleName: string
): Record<AccountFilter, number> {
	const count = (filter: AccountFilter) =>
		accounts.filter(account => matchesFilter(account, filter, adminRoleName)).length;
	return {
		all: accounts.length,
		admins: count('admins'),
		waiting: count('waiting'),
		disabled: count('disabled')
	};
}
