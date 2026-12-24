import { expect, test } from '@playwright/test';
import {
	AUTH_ME,
	BACKEND_ERROR_CODES,
	BACKEND_EXPENSES,
	POLICY_EXPIRED,
	SETTINGS,
	VEHICLE_CAMRY,
	createdExpenseReply,
	createdVehicleReply,
	dataEnvelope,
	errorEnvelope,
	pageEnvelope,
	signupSettingsReply
} from '../e2e/support/mock-api';
import { CONTRACTS, missingKeys } from './contracts';

test.describe('The parity check names every required key a response leaves out', () => {
	test("the mock's fixtures and envelopes carry every required key", () => {
		expect([
			...missingKeys('/auth/me', CONTRACTS.authMe, dataEnvelope(AUTH_ME)),
			...missingKeys('/vehicles', CONTRACTS.vehicles, dataEnvelope([VEHICLE_CAMRY])),
			...missingKeys('/expenses', CONTRACTS.expenses, pageEnvelope([BACKEND_EXPENSES[0]])),
			...missingKeys('/settings', CONTRACTS.settings, dataEnvelope(SETTINGS)),
			...missingKeys('/insurance', CONTRACTS.policies, dataEnvelope([POLICY_EXPIRED])),
			...missingKeys(
				'error',
				CONTRACTS.error,
				errorEnvelope(BACKEND_ERROR_CODES.demoReadOnly, 'refused')
			)
		]).toEqual([]);
	});

	test('/auth/me without the metadata the app reads is caught', () => {
		const { user, session } = AUTH_ME;
		expect(missingKeys('/auth/me', CONTRACTS.authMe, dataEnvelope({ user, session }))).toEqual([
			'/auth/me.data.demo: missing',
			'/auth/me.data.pendingApproval: missing',
			'/auth/me.data.setupPending: missing',
			'/auth/me.data.language: missing'
		]);
	});

	test('an error envelope without its code is caught', () => {
		expect(
			missingKeys('error', CONTRACTS.error, { success: false, error: { message: 'refused' } })
		).toEqual(['error.error.code: missing']);
	});

	test('a list row or page field that is missing is caught', () => {
		const { userId: _userId, ...rowWithoutOwner } = BACKEND_EXPENSES[0];
		expect(
			missingKeys('/expenses', CONTRACTS.expenses, {
				success: true,
				data: [rowWithoutOwner],
				pagination: { totalCount: 1, limit: 50, offset: 0 }
			})
		).toEqual(['/expenses.data[0].userId: missing', '/expenses.pagination.hasMore: missing']);
	});

	test('a list where an object belongs is caught', () => {
		expect(missingKeys('/vehicles', CONTRACTS.vehicles, { success: true, data: {} })).toEqual([
			'/vehicles.data: expected a list'
		]);
	});
});

test.describe("The mock's write replies carry only checked response fields", () => {
	test('the expense POST reply maps the fields the backend returns and drops the rest', () => {
		const reply = createdExpenseReply({
			vehicleId: VEHICLE_CAMRY.id,
			category: 'fuel',
			expenseAmount: 52.25,
			date: '2024-04-01T12:00:00.000Z',
			tags: ['road trip', 7],
			volume: 11.2,
			fuelType: 'premium',
			chargerType: 'jetpack',
			description: 'Shell',
			clientId: 'client-1',
			timeZone: 'America/New_York',
			forceOverwrite: false,
			userId: 'someone-else'
		});
		expect(reply).toMatchObject({
			id: 'expense-created',
			userId: AUTH_ME.user.id,
			vehicleId: VEHICLE_CAMRY.id,
			category: 'fuel',
			expenseAmount: 52.25,
			date: '2024-04-01T12:00:00.000Z',
			volume: 11.2,
			fuelType: 'premium',
			description: 'Shell',
			clientId: 'client-1'
		});
		const sent: Record<string, unknown> = JSON.parse(JSON.stringify(reply));
		expect(sent).not.toHaveProperty('timeZone');
		expect(sent).not.toHaveProperty('forceOverwrite');
		expect(sent).not.toHaveProperty('chargerType');
		expect(sent['tags']).toEqual([]);
	});

	test('the expense POST reply keeps its fixture values when the request sends the wrong types', () => {
		const reply = createdExpenseReply({ expenseAmount: '12', date: 5, vehicleId: null });
		expect(reply).toMatchObject({
			expenseAmount: 1,
			date: '2024-03-20T12:00:00.000Z',
			vehicleId: VEHICLE_CAMRY.id
		});
	});

	test('the vehicle POST reply maps the form fields and drops the rest', () => {
		const reply = createdVehicleReply({
			make: 'Tesla',
			model: 'Model 3',
			year: 2023,
			vehicleType: 'electric',
			vehicleKind: 'spaceship',
			licensePlate: 'TESLA1',
			initialMileage: 12000,
			unitPreferences: { distanceUnit: 'parsecs' }
		});
		expect(reply).toMatchObject({
			id: 'vehicle-created',
			make: 'Tesla',
			model: 'Model 3',
			year: 2023,
			vehicleType: 'electric',
			licensePlate: 'TESLA1',
			initialMileage: 12000
		});
		const sent: Record<string, unknown> = JSON.parse(JSON.stringify(reply));
		expect(sent).not.toHaveProperty('vehicleKind');
		expect(sent).not.toHaveProperty('unitPreferences');
	});

	test('the signup PUT reply takes only a known mode and a list of domains', () => {
		expect(signupSettingsReply({ mode: 'open', allowedDomains: ['example.org'] })).toMatchObject({
			mode: 'open',
			allowedDomains: ['example.org']
		});
		expect(signupSettingsReply({ mode: 'anyone', allowedDomains: 'example.org' })).toMatchObject({
			mode: 'approval',
			allowedDomains: ['example.com']
		});
	});
});
