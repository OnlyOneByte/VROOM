import type { AuditEvent } from '#lib/services/admin-api.ts';

const MODE_NAMES: Record<string, string> = {
	open: 'Open',
	approval: 'Approval',
	invite: 'Invite only',
	closed: 'Closed'
};

export const AUDIT_ACTION_LABELS: Record<string, string> = {
	'signup.settings_changed': 'Sign-up settings changed',
	'invite.created': 'Invite created',
	'invite.revoked': 'Invite revoked',
	'account.approved': 'Account approved',
	'account.rejected': 'Sign-up rejected',
	'account.disabled': 'Account turned off',
	'account.enabled': 'Account turned back on',
	'account.sessions_ended': 'Signed out everywhere',
	'account.deletion_scheduled': 'Account deletion scheduled',
	'account.deletion_completed': 'Account deleted',
	'role.created': 'Role created',
	'role.deleted': 'Role deleted',
	'role.permissions_changed': 'Role permissions changed',
	'role.assigned': 'Role given',
	'role.removed': 'Role taken away',
	'override.set': 'Permission set',
	'override.cleared': 'Permission cleared',
	'admin.first_assigned': 'First admin chosen',
	'server.setup_completed': 'Server set up',
	'server.features_changed': 'Server features changed',
	'server.private_network_changed': 'Private network list changed',
	'server.ai_changed': 'Server AI provider changed',
	'admin.recovered': 'Admin recovered from the host'
};

function detail(event: AuditEvent, key: string): unknown {
	return event.details?.[key];
}

function recordedRoleName(event: AuditEvent): string | null {
	const name = detail(event, 'roleName');
	return typeof name === 'string' && name.trim() ? name.trim() : null;
}

function targetOf(event: AuditEvent): string {
	if (event.targetName?.trim()) return event.targetName.trim();
	if (event.targetType === 'role') return recordedRoleName(event) ?? 'a deleted role';
	return 'an account';
}

function roleWord(event: AuditEvent): string {
	const name = recordedRoleName(event);
	return name ? `Role ${name}` : 'Role';
}

function capitalized(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function featuresSentence(event: AuditEvent): string {
	const parts: string[] = [];
	const stats = detail(event, 'communityStats');
	if (stats === 'off' || stats === 'local') {
		parts.push(`community stats turned ${stats === 'off' ? 'off' : 'on'}`);
	}
	const demo = detail(event, 'demoGarage');
	if (typeof demo === 'boolean') parts.push(`demo garage turned ${demo ? 'on' : 'off'}`);
	const collector = detail(event, 'communityCollector');
	if (typeof collector === 'boolean') {
		parts.push(`sharing with a community collector turned ${collector ? 'on' : 'off'}`);
	}
	if (detail(event, 'communityCollectorUrlChanged') === true) {
		parts.push('community collector address changed');
	}
	return parts.length > 0 ? capitalized(parts.join(', ')) : 'Server features changed';
}

function privateNetworkSentence(event: AuditEvent): string {
	if (detail(event, 'followsEnvironment') === true) {
		return 'Private network set to follow the environment';
	}
	const count = Number(detail(event, 'entryCount'));
	if (!Number.isInteger(count) || count < 1) return 'Private network list changed';
	return `Private network limited to ${count === 1 ? '1 address' : `${count} addresses`}`;
}

function serverAiSentence(event: AuditEvent): string {
	const parts: string[] = [];
	for (const [key, name] of [
		['llm', 'assistant'],
		['vision', 'receipt scanning']
	] as const) {
		const offered = detail(event, key);
		if (typeof offered === 'boolean') {
			parts.push(`server AI for ${name} ${offered ? 'set' : 'turned off'}`);
		}
	}
	const cap = Number(detail(event, 'monthlyCap'));
	if (Number.isInteger(cap) && cap > 0) parts.push(`monthly cap set to ${cap} requests`);
	return parts.length > 0 ? capitalized(parts.join(', ')) : 'Server AI provider changed';
}

export function auditSentence(event: AuditEvent): string {
	const target = targetOf(event);
	const mode = MODE_NAMES[String(detail(event, 'mode'))];
	switch (event.action) {
		case 'signup.settings_changed':
			return mode ? `Sign-up set to ${mode}` : 'Sign-up settings changed';
		case 'server.setup_completed':
			return mode ? `Server set up, sign-up ${mode}` : 'Server set up';
		case 'server.features_changed':
			return featuresSentence(event);
		case 'server.private_network_changed':
			return privateNetworkSentence(event);
		case 'server.ai_changed':
			return serverAiSentence(event);
		case 'account.approved':
			return `${capitalized(target)} approved`;
		case 'account.rejected':
			return 'A waiting sign-up was rejected';
		case 'account.disabled':
			return `${capitalized(target)} turned off`;
		case 'account.enabled':
			return `${capitalized(target)} turned back on`;
		case 'account.sessions_ended': {
			const count = Number(detail(event, 'count'));
			const sessions = count === 1 ? '1 session' : `${count} sessions`;
			return `${capitalized(target)} signed out everywhere (${sessions})`;
		}
		case 'account.deletion_scheduled':
			return `${capitalized(target)} scheduled for deletion`;
		case 'account.deletion_completed':
			return 'An account was deleted after its grace period';
		case 'role.created':
		case 'role.deleted':
		case 'role.permissions_changed':
			return `${AUDIT_ACTION_LABELS[event.action]}: ${target}`;
		case 'role.assigned':
			return `${roleWord(event)} given to ${target}`;
		case 'role.removed':
			return `${roleWord(event)} taken away from ${target}`;
		case 'override.set': {
			const effect = detail(event, 'effect') === 'deny' ? 'denied' : 'allowed';
			return `${String(detail(event, 'permission') ?? 'A permission')} ${effect} for ${target}`;
		}
		case 'override.cleared':
			return `Permission cleared for ${target}`;
		case 'admin.first_assigned':
			return `${capitalized(target)} became the first admin`;
		case 'admin.recovered':
			return `${capitalized(target)} made admin again from the host`;
		default:
			return AUDIT_ACTION_LABELS[event.action] ?? event.action;
	}
}

export function auditActor(event: AuditEvent): string {
	if (event.actorKind === 'system') return 'System';
	if (event.actorKind === 'recovery') return 'Host recovery';
	if (event.actorUserId === null) return 'A deleted account';
	return event.actorName?.trim() || 'An account';
}

export function endOfDaySeconds(date: string): number {
	return Math.floor(new Date(`${date}T23:59:59`).getTime() / 1000);
}
