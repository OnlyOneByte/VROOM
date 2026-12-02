import { describe, expect, test } from 'vitest';
import type { ServerAccount } from '#lib/services/admin-api.ts';
import {
	accountName,
	filterCounts,
	matchesSearch,
	signInLabel,
	vehiclesLabel
} from '#lib/utils/admin-accounts.ts';

const base: ServerAccount = {
	id: 'a',
	email: 'kim@example.com',
	displayName: 'Kim Lee',
	roles: ['Member'],
	admin: false,
	status: 'active',
	createdAt: null,
	lastSeenAt: null,
	vehicleCount: 2,
	expenseCount: 0,
	sharedVehicleCount: 0,
	sessionCount: 0,
	signInMethods: []
};

describe('account display helpers', () => {
	test('sign-in methods get their product names, unknown ids stay as they are', () => {
		expect(signInLabel(base)).toBe('—');
		expect(signInLabel({ ...base, signInMethods: ['github', 'oidc', 'authentik'] })).toBe(
			'GitHub, OIDC, authentik'
		);
	});

	test('vehicles show own and shared counts, and nothing for a waiting account', () => {
		expect(vehiclesLabel(base)).toBe('2 own');
		expect(vehiclesLabel({ ...base, vehicleCount: 0, sharedVehicleCount: 1 })).toBe(
			'0 own · 1 shared'
		);
		expect(vehiclesLabel({ ...base, status: 'waiting' })).toBe('—');
	});

	test('a blank display name falls back to the email', () => {
		expect(accountName({ ...base, displayName: '  ' })).toBe('kim@example.com');
		expect(accountName({ ...base, displayName: null })).toBe('kim@example.com');
	});

	test('search matches name or email, ignoring case and spaces around it', () => {
		expect(matchesSearch(base, ' LEE ')).toBe(true);
		expect(matchesSearch(base, 'example.com')).toBe(true);
		expect(matchesSearch(base, 'sam')).toBe(false);
		expect(matchesSearch(base, '')).toBe(true);
	});

	test('Admins counts the accounts the server marks as admin, whatever the role is called', () => {
		const accounts = [
			{ ...base, roles: ['Server boss', 'Member'], admin: true },
			{ ...base, roles: ['Admin'] },
			{ ...base, status: 'waiting' as const },
			{ ...base, status: 'disabled' as const }
		];
		expect(filterCounts(accounts)).toEqual({
			all: 4,
			admins: 1,
			waiting: 1,
			disabled: 1
		});
	});
});
