import { expect, test } from '@playwright/test';
import {
	AUTH_ME,
	BACKEND_ERROR_CODES,
	BACKEND_EXPENSES,
	POLICY_EXPIRED,
	SETTINGS,
	SYNC_STATUS,
	VEHICLE_CAMRY,
	createdExpenseReply,
	createdVehicleReply,
	dataEnvelope,
	errorEnvelope,
	pageEnvelope,
	signupSettingsReply
} from '../e2e/support/mock-api';
import { CONTRACTS, missingKeys, type Contract } from './contracts';

test.describe('The parity check names every required key a response leaves out', () => {
	test("the mock's fixtures and envelopes carry every required key", () => {
		expect([
			...missingKeys('/auth/me', CONTRACTS.authMe, dataEnvelope(AUTH_ME)),
			...missingKeys('/vehicles', CONTRACTS.vehicles, dataEnvelope([VEHICLE_CAMRY])),
			...missingKeys('/expenses', CONTRACTS.expenses, pageEnvelope([BACKEND_EXPENSES[0]])),
			...missingKeys('/settings', CONTRACTS.settings, dataEnvelope(SETTINGS)),
			...missingKeys('/sync/status', CONTRACTS.syncStatus, dataEnvelope(SYNC_STATUS)),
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

	test('null in place of a required nested object is caught', () => {
		expect(
			missingKeys('/auth/me', CONTRACTS.authMe, dataEnvelope({ ...AUTH_ME, user: null }))
		).toEqual(['/auth/me.data.user: null where an object belongs']);
		expect(
			missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({ ...SETTINGS, unitPreferences: null })
			)
		).toEqual(['/settings.data.unitPreferences: null where an object belongs']);
		expect(missingKeys('/settings', CONTRACTS.settings, { success: true, data: null })).toEqual([
			'/settings.data: null where an object belongs'
		]);
		expect(
			missingKeys('/expenses', CONTRACTS.expenses, {
				...pageEnvelope([BACKEND_EXPENSES[0]]),
				pagination: null
			})
		).toEqual(['/expenses.pagination: null where an object belongs']);
	});

	test('null in place of a required list is caught', () => {
		expect(missingKeys('/vehicles', CONTRACTS.vehicles, { success: true, data: null })).toEqual([
			'/vehicles.data: null where a list belongs'
		]);
		expect(
			missingKeys('/expenses', CONTRACTS.expenses, { ...pageEnvelope([]), data: null })
		).toEqual(['/expenses.data: null where a list belongs']);
	});

	test('a required list inside a row that is null or missing is caught', () => {
		const { terms: _terms, ...policyWithoutTerms } = POLICY_EXPIRED;
		expect([
			...missingKeys(
				'/insurance',
				CONTRACTS.policies,
				dataEnvelope([{ ...POLICY_EXPIRED, terms: null }])
			),
			...missingKeys('/insurance', CONTRACTS.policies, dataEnvelope([policyWithoutTerms]))
		]).toEqual([
			'/insurance.data[0].terms: null where a list belongs',
			'/insurance.data[0].terms: missing'
		]);
		expect(
			missingKeys(
				'/insurance',
				CONTRACTS.policies,
				dataEnvelope([{ ...POLICY_EXPIRED, vehicleIds: {} }])
			)
		).toEqual(['/insurance.data[0].vehicleIds: expected a list']);
	});

	test('a bad row after a valid one is caught', () => {
		const { terms: _terms, ...policyWithoutTerms } = POLICY_EXPIRED;
		const { userId: _userId, ...rowWithoutOwner } = BACKEND_EXPENSES[1];
		expect([
			...missingKeys(
				'/insurance',
				CONTRACTS.policies,
				dataEnvelope([POLICY_EXPIRED, { ...POLICY_EXPIRED, terms: null }])
			),
			...missingKeys(
				'/insurance',
				CONTRACTS.policies,
				dataEnvelope([POLICY_EXPIRED, POLICY_EXPIRED, policyWithoutTerms])
			),
			...missingKeys(
				'/expenses',
				CONTRACTS.expenses,
				pageEnvelope([BACKEND_EXPENSES[0], rowWithoutOwner])
			)
		]).toEqual([
			'/insurance.data[1].terms: null where a list belongs',
			'/insurance.data[2].terms: missing',
			'/expenses.data[1].userId: missing'
		]);
	});

	test('a required key sent as undefined is caught, since JSON drops it', () => {
		expect([
			...missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({ ...SETTINGS, checkinSettings: undefined })
			),
			...missingKeys(
				'/insurance',
				CONTRACTS.policies,
				dataEnvelope([POLICY_EXPIRED, { ...POLICY_EXPIRED, terms: undefined }])
			),
			...missingKeys(
				'/expenses',
				CONTRACTS.expenses,
				pageEnvelope([{ ...BACKEND_EXPENSES[0], tags: undefined }])
			)
		]).toEqual([
			'/settings.data.checkinSettings: missing',
			'/insurance.data[1].terms: missing',
			'/expenses.data[0].tags: missing'
		]);
	});

	test('an expense sent with tags null, as a split row stores it, is accepted, but its tags key is still required', () => {
		const { tags: _tags, ...rowWithoutTags } = BACKEND_EXPENSES[1];
		expect(
			missingKeys(
				'/expenses',
				CONTRACTS.expenses,
				pageEnvelope([BACKEND_EXPENSES[0], { ...BACKEND_EXPENSES[1], tags: null }])
			)
		).toEqual([]);
		expect(
			missingKeys(
				'/expenses',
				CONTRACTS.expenses,
				pageEnvelope([BACKEND_EXPENSES[0], rowWithoutTags])
			)
		).toEqual(['/expenses.data[1].tags: missing']);
		expect(
			missingKeys(
				'/expenses',
				CONTRACTS.expenses,
				pageEnvelope([{ ...BACKEND_EXPENSES[0], tags: 'brakes' }])
			)
		).toEqual(['/expenses.data[0].tags: expected a list']);
	});

	test('a required settings object that is null or missing is caught', () => {
		const { checkinSettings: _checkin, ...settingsWithoutCheckin } = SETTINGS;
		expect([
			...missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({ ...SETTINGS, checkinSettings: null })
			),
			...missingKeys('/settings', CONTRACTS.settings, dataEnvelope(settingsWithoutCheckin)),
			...missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({ ...SETTINGS, checkinSettings: { intervalMin: 5 } })
			)
		]).toEqual([
			'/settings.data.checkinSettings: null where an object belongs',
			'/settings.data.checkinSettings: missing',
			'/settings.data.checkinSettings.distanceM: missing',
			'/settings.data.checkinSettings.wakeLock: missing'
		]);
	});

	test('null is accepted where the settings type allows it, and the key must still be sent', () => {
		expect(
			missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({
					...SETTINGS,
					storageConfig: null,
					backupConfig: null,
					providerDefaults: null
				})
			)
		).toEqual([]);
		const { backupConfig: _backup, ...settingsWithoutBackup } = SETTINGS;
		expect(
			missingKeys('/settings', CONTRACTS.settings, dataEnvelope(settingsWithoutBackup))
		).toEqual(['/settings.data.backupConfig: missing']);
		expect(
			missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({ ...SETTINGS, backupConfig: 'none' })
			)
		).toEqual(['/settings.data.backupConfig: expected an object']);
	});

	test('a required object inside a settings config that is sent is checked', () => {
		const { defaults: _defaults, ...storageWithoutDefaults } = SETTINGS.storageConfig ?? {};
		expect([
			...missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({ ...SETTINGS, backupConfig: { providers: null } })
			),
			...missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({ ...SETTINGS, backupConfig: {} })
			),
			...missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({ ...SETTINGS, storageConfig: storageWithoutDefaults })
			),
			...missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({
					...SETTINGS,
					storageConfig: { ...SETTINGS.storageConfig, providerCategories: null }
				})
			),
			...missingKeys(
				'/settings',
				CONTRACTS.settings,
				dataEnvelope({ ...SETTINGS, backupConfig: { providers: [] } })
			)
		]).toEqual([
			'/settings.data.backupConfig.providers: null where an object belongs',
			'/settings.data.backupConfig.providers: missing',
			'/settings.data.storageConfig.defaults: missing',
			'/settings.data.storageConfig.providerCategories: null where an object belongs',
			'/settings.data.backupConfig.providers: expected an object'
		]);
	});

	test('null for a nested value the contract does not require is accepted', () => {
		const optionalPartner: Contract = {
			required: ['id'],
			fields: { partner: { required: ['id'] } }
		};
		expect(missingKeys('row', optionalPartner, { id: 'a', partner: null })).toEqual([]);
		expect(missingKeys('row', optionalPartner, { id: 'a', partner: {} })).toEqual([
			'row.partner.id: missing'
		]);
	});

	test('a /sync/status without the fields the server always sends is caught', () => {
		const { syncInProgress: _busy, lastSyncDate: _synced, ...partial } = SYNC_STATUS;
		expect(missingKeys('/sync/status', CONTRACTS.syncStatus, dataEnvelope(partial))).toEqual([
			'/sync/status.data.lastSyncDate: missing',
			'/sync/status.data.syncInProgress: missing'
		]);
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

	test('the vehicle POST reply maps the form fields and keeps the response fields the server adds', () => {
		const reply = createdVehicleReply({
			make: 'Tesla',
			model: 'Model 3',
			year: 2023,
			vehicleType: 'electric',
			vehicleKind: 'van',
			licensePlate: 'TESLA1',
			initialMileage: 12000,
			unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' },
			color: 'red'
		});
		expect(reply).toMatchObject({
			id: 'vehicle-created',
			userId: AUTH_ME.user.id,
			make: 'Tesla',
			model: 'Model 3',
			year: 2023,
			vehicleType: 'electric',
			vehicleKind: 'van',
			licensePlate: 'TESLA1',
			initialMileage: 12000,
			unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' },
			ownerCurrency: SETTINGS.currencyUnit,
			carShareEnabled: false
		});
		expect(JSON.parse(JSON.stringify(reply))).not.toHaveProperty('color');
	});

	test('the vehicle POST reply keeps the catalogue model of a catalogue-backed vehicle', () => {
		expect(
			createdVehicleReply({
				make: 'Honda',
				model: 'Civic EX',
				year: 2019,
				catalogModelId: 'honda-civic'
			})
		).toMatchObject({ make: 'Honda', model: 'Civic EX', catalogModelId: 'honda-civic' });
		const sent = JSON.parse(JSON.stringify(createdVehicleReply({ make: 'Honda', model: 'Civic' })));
		expect(sent).toMatchObject({
			catalogModelId: null,
			archivedAt: null,
			soldAt: null,
			salePrice: null,
			archiveNote: null
		});
		expect(createdVehicleReply({ catalogModelId: 7 }).catalogModelId).toBeNull();
	});

	test('the vehicle POST reply sends null for each unset field, as the server does', () => {
		const sent = JSON.parse(
			JSON.stringify(
				createdVehicleReply({
					make: 'Honda',
					model: 'Civic EX',
					year: 2019,
					catalogModelId: 'honda-civic'
				})
			)
		);
		expect(sent).toMatchObject({
			catalogModelId: 'honda-civic',
			licensePlate: null,
			nickname: null,
			vin: null,
			initialMileage: null,
			purchasePrice: null,
			purchaseDate: null
		});
	});

	test('the vehicle POST reply ignores values the server would refuse and keeps its defaults', () => {
		const reply = createdVehicleReply({
			make: 'Tesla',
			model: 'Model 3',
			year: 2023,
			vehicleKind: 'spaceship',
			unitPreferences: { distanceUnit: 'parsecs' }
		});
		expect(reply).toMatchObject({
			vehicleType: 'gas',
			vehicleKind: 'car',
			unitPreferences: SETTINGS.unitPreferences,
			ownerCurrency: SETTINGS.currencyUnit
		});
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
