import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { formatNumber } from '#lib/utils/formatters.ts';
import { validateExpenseField } from '../expense-form-validation';

interface Case {
	name: string;
	readings: { day: string; mileage: number }[];
	day: string;
	mileage: number;
	expected: { side: 'before' | 'after'; value: number } | null;
}

const CASES = JSON.parse(
	readFileSync(
		resolve(
			dirname(fileURLToPath(import.meta.url)),
			'../../../../../../../backend/src/test-helpers/odometer-parity-cases.json'
		),
		'utf8'
	)
) as Case[];

type Ctx = Parameters<typeof validateExpenseField>[1];

function check(readings: Case['readings'], day: string, mileage: number, expenseId?: string) {
	return validateExpenseField('mileage', {
		expenseId,
		category: 'misc',
		vehicle: null,
		volumeUnit: 'liters',
		chargeUnit: 'kwh',
		allVehicleExpenses: readings.map((r, i) => ({
			id: `r${i}`,
			date: new Date(`${r.day}T12:00:00`).toISOString(),
			mileage: r.mileage
		})),
		formData: { mileage: String(mileage), date: day }
	} as Ctx);
}

function message(expected: Case['expected']) {
	if (!expected) return null;
	return expected.side === 'before'
		? `Mileage must be greater than ${formatNumber(expected.value, 0)} (from earlier entry)`
		: `Mileage must be less than ${formatNumber(expected.value, 0)} (from later entry)`;
}

describe('the expense form odometer check matches the server (shared cases)', () => {
	test.each(CASES)('$name', ({ readings, day, mileage, expected }) => {
		expect(check(readings, day, mileage)).toBe(message(expected));
	});
});

describe('when the form has a full page of the latest 100 entries', () => {
	const readings = [
		{ day: '2025-03-10', mileage: 2000 },
		...Array.from({ length: 99 }, () => ({ day: '2025-03-20', mileage: 3000 }))
	];

	test('a date before the oldest loaded day leaves both checks to the server', () => {
		expect(check(readings, '2025-03-05', 5000)).toBeNull();
	});

	test('a date on the oldest loaded day still checks the later day', () => {
		expect(check(readings, '2025-03-10', 3500)).toBe(message({ side: 'after', value: 3000 }));
	});

	test('a date after the oldest loaded day checks both sides as usual', () => {
		expect(check(readings, '2025-03-15', 1500)).toBe(message({ side: 'before', value: 2000 }));
	});

	test('editing an entry of a full page still counts it, so an early date is left to the server', () => {
		expect(check(readings, '2025-03-05', 5000, 'r1')).toBeNull();
	});

	test('with fewer than 100 entries, an early date is still checked against the later day', () => {
		expect(check(readings.slice(0, 2), '2025-03-05', 5000)).toBe(
			message({ side: 'after', value: 2000 })
		);
	});
});

describe('a queued entry that carries a plain date', () => {
	const zone = process.env['TZ'];
	beforeEach(() => {
		process.env['TZ'] = 'America/Los_Angeles';
	});
	afterEach(() => {
		if (zone === undefined) delete process.env['TZ'];
		else process.env['TZ'] = zone;
	});

	test('stays on its own day west of UTC', () => {
		const result = validateExpenseField('mileage', {
			category: 'misc',
			vehicle: null,
			volumeUnit: 'liters',
			chargeUnit: 'kwh',
			allVehicleExpenses: [{ id: 'queued', date: '2025-03-10', mileage: 2000 }],
			formData: { mileage: '1500', date: '2025-03-10' }
		} as Ctx);
		expect(result).toBeNull();
	});
});
