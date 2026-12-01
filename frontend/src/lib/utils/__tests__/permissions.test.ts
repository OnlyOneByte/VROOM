import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { can, type PackedRules } from '#lib/utils/permissions.ts';
import { canOnVehicle, type VehicleRule } from '#lib/utils/vehicle-rules.ts';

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
