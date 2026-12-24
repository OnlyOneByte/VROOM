import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { AuditEvent } from '#lib/services/admin-api.ts';
import {
	AUDIT_ACTION_LABELS,
	auditActor,
	auditSentence,
	endOfDaySeconds
} from '#lib/utils/audit-entries.ts';

function event(action: string, extra: Partial<AuditEvent> = {}): AuditEvent {
	return {
		id: 'e1',
		occurredAt: 1_700_000_000,
		actorUserId: 'u1',
		actorKind: 'user',
		actorName: 'Alex Kim',
		action,
		targetType: 'user',
		targetId: 'u2',
		targetName: 'Morgan Lee',
		details: null,
		...extra
	};
}

describe('audit log wording', () => {
	test('server feature changes say which feature went on or off', () => {
		const changed = (details: Record<string, unknown>) =>
			auditSentence(event('server.features_changed', { targetType: 'server', details }));
		expect(changed({ demoGarage: true })).toBe('Demo garage turned on');
		expect(changed({ communityStats: 'off', demoGarage: false })).toBe(
			'Community stats turned off, demo garage turned off'
		);
		expect(changed({})).toBe('Server features changed');
		expect(changed({ communityCollector: true, communityCollectorUrlChanged: true })).toBe(
			'Sharing with a community collector turned on, community collector address changed'
		);
		expect(changed({ communityCollector: false })).toBe(
			'Sharing with a community collector turned off'
		);
	});

	test('server AI changes say what is offered and the cap, never which provider', () => {
		const changed = (details: Record<string, unknown>) =>
			auditSentence(event('server.ai_changed', { targetType: 'server', details }));
		expect(changed({ llm: true, monthlyCap: 200 })).toBe(
			'Server AI for assistant set, monthly cap set to 200 requests'
		);
		expect(changed({ vision: false })).toBe('Server AI for receipt scanning turned off');
		expect(changed({})).toBe('Server AI provider changed');
	});

	test('private network changes say how many addresses, never which', () => {
		const changed = (details: Record<string, unknown>) =>
			auditSentence(event('server.private_network_changed', { targetType: 'server', details }));
		expect(changed({ entryCount: 1, followsEnvironment: false })).toBe(
			'Private network limited to 1 address'
		);
		expect(changed({ entryCount: 3, followsEnvironment: false })).toBe(
			'Private network limited to 3 addresses'
		);
		expect(changed({ entryCount: 0, followsEnvironment: true })).toBe(
			'Private network set to follow the environment'
		);
		expect(changed({})).toBe('Private network list changed');
	});

	test('says what happened to whom in plain words', () => {
		expect(auditSentence(event('account.disabled'))).toBe('Morgan Lee turned off');
		expect(auditSentence(event('account.sessions_ended', { details: { count: 1 } }))).toBe(
			'Morgan Lee signed out everywhere (1 session)'
		);
		expect(auditSentence(event('signup.settings_changed', { details: { mode: 'invite' } }))).toBe(
			'Sign-up set to Invite only'
		);
		expect(
			auditSentence(event('override.set', { details: { permission: 'x.read', effect: 'deny' } }))
		).toBe('x.read denied for Morgan Lee');
		expect(auditSentence(event('role.deleted', { targetType: 'role', targetName: 'Family' }))).toBe(
			'Role deleted: Family'
		);
	});

	test('role rows name the role, from the name recorded when it happened', () => {
		expect(auditSentence(event('role.assigned', { details: { roleName: 'Support' } }))).toBe(
			'Role Support given to Morgan Lee'
		);
		expect(auditSentence(event('role.removed', { details: { roleName: 'Support' } }))).toBe(
			'Role Support taken away from Morgan Lee'
		);
		expect(
			auditSentence(
				event('role.deleted', {
					targetType: 'role',
					targetName: null,
					details: { roleName: 'Support' }
				})
			)
		).toBe('Role deleted: Support');
		expect(auditSentence(event('role.assigned'))).toBe('Role given to Morgan Lee');
	});

	test('a gone account or role still reads as a sentence', () => {
		expect(auditSentence(event('account.enabled', { targetName: null }))).toBe(
			'An account turned back on'
		);
		expect(auditSentence(event('role.deleted', { targetType: 'role', targetName: null }))).toBe(
			'Role deleted: a deleted role'
		);
		expect(auditSentence(event('account.rejected', { targetName: null }))).toBe(
			'A waiting sign-up was rejected'
		);
	});

	test('every action the server records has a label', () => {
		for (const action of Object.keys(AUDIT_ACTION_LABELS)) {
			expect(auditSentence(event(action))).not.toBe(action);
		}
	});

	test('names who acted, including the system and host recovery', () => {
		expect(auditActor(event('invite.revoked'))).toBe('Alex Kim');
		expect(auditActor(event('invite.revoked', { actorKind: 'system', actorName: null }))).toBe(
			'System'
		);
		expect(auditActor(event('admin.recovered', { actorKind: 'recovery' }))).toBe('Host recovery');
		expect(auditActor(event('invite.revoked', { actorUserId: null, actorName: null }))).toBe(
			'A deleted account'
		);
		expect(auditActor(event('invite.revoked', { actorName: null }))).toBe('An account');
	});

	test('a chosen day includes everything until its last second', () => {
		const end = endOfDaySeconds('2026-11-20');
		expect(new Date(end * 1000).getDate()).toBe(20);
		expect(new Date((end + 1) * 1000).getDate()).toBe(21);
	});
});

const BACKEND_AUDIT_LOG = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../../../backend/src/api/audit/audit-log.ts'
);

function backendAuditActions(): string[] {
	const src = readFileSync(BACKEND_AUDIT_LOG, 'utf8');
	const block = src.match(/const AUDIT_DETAIL_KEYS = \{([\s\S]*?)\} as const;/)?.[1];
	if (!block) throw new Error(`AUDIT_DETAIL_KEYS not found in ${BACKEND_AUDIT_LOG}`);
	return [...block.matchAll(/^\s*'([a-z_]+\.[a-z_]+)':/gm)].map(m => m[1] as string);
}

describe('audit action filter parity with the backend', () => {
	test('offers every action the server can record, and only those', () => {
		const backend = backendAuditActions();
		expect(backend).toContain('insurance.premium_recalculated');
		expect(Object.keys(AUDIT_ACTION_LABELS).sort()).toEqual([...backend].sort());
	});

	test('a premium recalculation reads as a sentence', () => {
		expect(
			auditSentence(
				event('insurance.premium_recalculated', { targetType: 'insurance_term', targetName: null })
			)
		).toBe('Insurance premium recalculated');
	});
});
