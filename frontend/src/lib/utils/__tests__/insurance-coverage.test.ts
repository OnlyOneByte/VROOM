import { describe, expect, it } from 'vitest';
import {
	coverageLabel,
	coverageRows,
	coverageValue,
	stillOnTerm
} from '#lib/utils/insurance-coverage.ts';
import type { InsuranceCoverage } from '#lib/types/index.ts';

const coverage = (overrides: Partial<InsuranceCoverage>): InsuranceCoverage => ({
	id: 'c',
	vehicleId: null,
	code: 'other',
	label: null,
	limitPerPerson: null,
	limitPerAccident: null,
	limitAmount: null,
	limitPerDay: null,
	deductible: null,
	fromBefore: false,
	...overrides
});

describe('stillOnTerm', () => {
	const today = new Date(2026, 11, 19, 12);

	it('keeps a car with no removal date, even when the field is missing', () => {
		expect(stillOnTerm({ removedOn: null }, today)).toBe(true);
		expect(stillOnTerm({} as { removedOn: string | null }, today)).toBe(true);
	});

	it('keeps a car until its local removal day', () => {
		expect(stillOnTerm({ removedOn: '2026-12-20' }, today)).toBe(true);
		expect(stillOnTerm({ removedOn: '2026-12-19' }, today)).toBe(false);
		expect(stillOnTerm({ removedOn: '2026-01-01' }, today)).toBe(false);
	});
});

describe('coverageLabel', () => {
	it('prefers the label the owner typed', () => {
		expect(coverageLabel({ code: 'other', label: ' Pet injury ' })).toBe('Pet injury');
	});

	it('names known codes in plain words', () => {
		expect(coverageLabel({ code: 'um_bi', label: null })).toBe('Uninsured motorist injury');
	});
});

describe('coverageValue', () => {
	it('joins per-person and per-accident limits', () => {
		expect(
			coverageValue(coverage({ code: 'bi', limitPerPerson: 100000, limitPerAccident: 300000 }))
		).toBe('$100,000.00 / $300,000.00');
	});

	it('shows a deductible and a daily limit', () => {
		expect(coverageValue(coverage({ deductible: 500 }))).toBe('$500.00 deductible');
		expect(coverageValue(coverage({ limitPerDay: 40, limitAmount: 1200 }))).toBe(
			'$40.00/day · up to $1,200.00'
		);
	});

	it('says included when no amounts are set', () => {
		expect(coverageValue(coverage({ code: 'roadside' }))).toBe('Included');
	});
});

describe('coverageRows', () => {
	it('puts policy-wide and per-car values of one coverage on one row', () => {
		const rows = coverageRows(
			[
				coverage({ id: '1', code: 'bi', limitPerPerson: 100000 }),
				coverage({ id: '2', code: 'collision', vehicleId: 'a', deductible: 500 }),
				coverage({ id: '3', code: 'collision', vehicleId: 'b', deductible: 1000 })
			],
			['a', 'b']
		);
		expect(rows.map(r => r.label)).toEqual(['Bodily injury liability', 'Collision']);
		expect(rows[0]?.shared).toBe('$100,000.00');
		expect(Object.fromEntries(rows[1]?.byCar ?? [])).toEqual({
			a: '$500.00 deductible',
			b: '$1,000.00 deductible'
		});
	});

	it('gives rows with the same shown label distinct keys and ignores label spacing', () => {
		const rows = coverageRows(
			[
				coverage({ id: '1', code: 'collision', deductible: 500 }),
				coverage({ id: '2', code: 'other', label: 'Collision' }),
				coverage({ id: '3', code: 'other', label: 'Pet', vehicleId: 'a' }),
				coverage({ id: '4', code: 'other', label: 'Pet ', vehicleId: 'b' })
			],
			['a', 'b']
		);
		expect(rows.map(r => r.label)).toEqual(['Collision', 'Collision', 'Pet']);
		expect(new Set(rows.map(r => r.key)).size).toBe(3);
		expect(rows[2]?.byCar.size).toBe(2);
	});

	it('leaves out coverages for cars not on the term', () => {
		const rows = coverageRows([coverage({ code: 'collision', vehicleId: 'gone' })], ['a']);
		expect(rows).toEqual([]);
	});
});
