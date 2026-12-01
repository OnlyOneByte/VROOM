import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { can, type PackedRules } from '#lib/utils/permissions.ts';
import { canOnVehicle, type VehicleRule } from '#lib/utils/vehicle-rules.ts';
import { mayDeleteExpenses, spansOtherCars } from '#lib/utils/expense-delete-rules.ts';

const CASES = JSON.parse(
	readFileSync(
		resolve(
			dirname(fileURLToPath(import.meta.url)),
			'../../../../../backend/src/permissions/__tests__/resolution.cases.json'
		),
		'utf8'
	)
) as {
	name: string;
	permission: string;
	entry?: 'own' | 'other';
	decision: { allow: boolean };
	packed: PackedRules;
}[];

describe('resolution.cases.json against the packed rules', () => {
	test('the shared table is not empty', () => {
		expect(CASES.length).toBeGreaterThan(20);
	});

	test.each(CASES)('$name', ({ permission, entry, decision, packed }) => {
		expect(can(packed, permission, entry)).toBe(decision.allow);
	});

	test.each(CASES)('per-car check agrees: $name', ({ permission, entry, decision, packed }) => {
		const vehicle = { rules: packed as unknown as VehicleRule[] };
		expect(canOnVehicle(vehicle, permission, entry)).toBe(decision.allow);
	});
});

describe('per-car rules', () => {
	test('a later deny overrides an earlier allow, as on the server', () => {
		const rules: VehicleRule[] = [
			['vehicle.expense.write', 'all'],
			['vehicle.expense.write', 'all', 0, 1]
		];
		expect(canOnVehicle({ rules }, 'vehicle.expense.write')).toBe(false);
		expect(can(rules as unknown as PackedRules, 'vehicle.expense.write')).toBe(false);
	});

	test('a car without rules is open to its owner and closed to a member', () => {
		expect(canOnVehicle({}, 'vehicle.expense.write')).toBe(true);
		expect(canOnVehicle({ sharedAccess: {} }, 'vehicle.expense.write')).toBe(false);
		expect(canOnVehicle(null, 'vehicle.read')).toBe(false);
	});
});

describe('deleting expenses across cars', () => {
	const mine = { id: 'mine' };
	const deletesAll = {
		id: 'a',
		sharedAccess: {},
		rules: [['vehicle.expense.delete', 'all']] as VehicleRule[]
	};
	const deletesOwn = {
		id: 'b',
		sharedAccess: {},
		rules: [['vehicle.expense.delete_own', 'all']] as VehicleRule[]
	};
	const addsOnly = {
		id: 'c',
		sharedAccess: {},
		rules: [['vehicle.expense.write', 'all']] as VehicleRule[]
	};
	const fleet = [mine, deletesAll, deletesOwn, addsOnly];

	test('every leg must be deletable on its own car', () => {
		expect(mayDeleteExpenses(fleet, [{ vehicleId: 'mine' }, { vehicleId: 'a' }])).toBe(true);
		expect(mayDeleteExpenses(fleet, [{ vehicleId: 'mine' }, { vehicleId: 'c' }])).toBe(false);
	});

	test('delete-own allows only what you added', () => {
		expect(mayDeleteExpenses(fleet, [{ vehicleId: 'b', ownEntry: true }])).toBe(true);
		expect(mayDeleteExpenses(fleet, [{ vehicleId: 'b' }])).toBe(false);
	});

	test('a leg on a car not in the list, or no legs at all, is not deletable', () => {
		expect(mayDeleteExpenses(fleet, [{ vehicleId: 'mine' }, { vehicleId: 'gone' }])).toBe(false);
		expect(mayDeleteExpenses(fleet, [])).toBe(false);
	});

	test('a split leg spans other cars when the group total is more than its own amount', () => {
		expect(spansOtherCars({ vehicleId: 'a', groupId: 'g', groupTotal: 100, amount: 40 })).toBe(
			true
		);
		expect(spansOtherCars({ vehicleId: 'a', groupId: 'g', groupTotal: 40, amount: 40 })).toBe(
			false
		);
		expect(spansOtherCars({ vehicleId: 'a', amount: 40 })).toBe(false);
	});
});
