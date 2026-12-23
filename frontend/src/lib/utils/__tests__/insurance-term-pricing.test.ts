import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fc from 'fast-check';
import type { InsuranceTerm } from '#lib/types/index.ts';
import { dateOnlyToISO, fromMinor, toDateInputValue, toMinor } from '#lib/utils/formatters.ts';
import { splitProblem } from '#lib/utils/split-allocations.ts';
import {
	changedTermDate,
	coverageChanged,
	draftTermPremium,
	effectiveTermCost,
	keepsSavedPremium,
	savedSplitDraft,
	termBillingMonths,
	termFieldChanges,
	termFigures,
	termPremiumShares
} from '#lib/utils/insurance.ts';

const TERM_BILLING_CASES = JSON.parse(
	readFileSync(
		resolve(
			dirname(fileURLToPath(import.meta.url)),
			'../../../../../backend/src/utils/__tests__/term-billing-months.cases.json'
		),
		'utf8'
	)
) as { start: string; end: string; months: number }[];

const FORM_BILLING_CASES = JSON.parse(
	readFileSync(
		resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/term-billing-cases.json'),
		'utf8'
	)
) as {
	zone: string;
	start: string;
	end: string;
	monthlyCost: number;
	months: number;
	total: number;
	allocations: number[];
}[];

const ORIGINAL_TZ = process.env['TZ'];

afterAll(() => {
	if (ORIGINAL_TZ === undefined) delete process.env['TZ'];
	else process.env['TZ'] = ORIGINAL_TZ;
});

const ZONES = [
	{ zone: 'Pacific/Auckland', januaryOffsetMinutes: -780 },
	{ zone: 'Etc/GMT-13', januaryOffsetMinutes: -780 },
	{ zone: 'Pacific/Kiritimati', januaryOffsetMinutes: -840 },
	{ zone: 'Etc/GMT+11', januaryOffsetMinutes: 660 },
	{ zone: 'UTC', januaryOffsetMinutes: 0 }
];

const dayOnly = (iso: string) => iso.slice(0, 10);

const savedTerm = (overrides: Partial<InsuranceTerm> = {}): InsuranceTerm => ({
	id: 't1',
	policyId: 'p1',
	startDate: dateOnlyToISO('2026-03-15'),
	endDate: dateOnlyToISO('2026-04-15'),
	totalCost: null,
	monthlyCost: 100,
	premiumShares: [
		{ vehicleId: 'v1', amount: 66.67 },
		{ vehicleId: 'v2', amount: 133.34 }
	],
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z',
	...overrides
});

describe.each(ZONES)('term pricing typed in $zone', ({ zone, januaryOffsetMinutes }) => {
	beforeAll(() => {
		process.env['TZ'] = zone;
	});

	test('the time zone pin is in effect', () => {
		expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(januaryOffsetMinutes);
	});

	test.each(TERM_BILLING_CASES)(
		'typed $start -> $end is $months billed months, as the API counts',
		({ start, end, months }) => {
			expect(termBillingMonths(dayOnly(start), dayOnly(end))).toBe(months);
		}
	);

	test('a monthly-only term typed one month long costs one month', () => {
		expect(
			effectiveTermCost({
				totalCost: '',
				monthlyCost: '100',
				startDate: '2026-03-15',
				endDate: '2026-04-15'
			})
		).toBe(100);
	});

	test('100 a month typed from 2025-01-15 to 2025-07-15 costs 600', () => {
		expect(
			effectiveTermCost({
				totalCost: '',
				monthlyCost: '100',
				startDate: '2025-01-15',
				endDate: '2025-07-15'
			})
		).toBe(600);
	});

	test('the typed day pair counts the same months as those days saved at local noon', () => {
		const day = fc
			.date({ min: new Date('2000-01-01T00:00:00Z'), max: new Date('2060-12-31T00:00:00Z') })
			.filter(d => !Number.isNaN(d.getTime()))
			.map(d => d.toISOString().slice(0, 10));
		fc.assert(
			fc.property(day, day, (start, end) => {
				expect(termBillingMonths(start, end)).toBe(
					termBillingMonths(new Date(dateOnlyToISO(start)), new Date(dateOnlyToISO(end)))
				);
			})
		);
	});

	test('an untouched saved term keeps the premium its expenses hold', () => {
		const draft = {
			totalCost: '',
			monthlyCost: '100.00',
			startDate: '2026-03-15',
			endDate: '2026-04-15'
		};
		expect(draftTermPremium(draft, savedTerm())).toBe(200.01);
	});

	test.each([
		['monthly cost', { monthlyCost: '120' }, 120],
		['total cost', { totalCost: '900' }, 900],
		['start date', { startDate: '2026-02-15' }, 200],
		['end date', { endDate: '2026-05-15' }, 200]
	])('changing the %s recalculates the premium', (_field, change, premium) => {
		const draft = {
			totalCost: '',
			monthlyCost: '100',
			startDate: '2026-03-15',
			endDate: '2026-04-15',
			...change
		};
		expect(draftTermPremium(draft, savedTerm())).toBe(premium);
	});

	test('a legacy monthly-only term with a fixed-dollar split passes the split check when only the policy number changes', () => {
		const legacy = savedTerm({
			policyNumber: 'OLD-1',
			premiumSplit: {
				method: 'absolute',
				allocations: [
					{ vehicleId: 'v1', amount: 120 },
					{ vehicleId: 'v2', amount: 80 }
				]
			},
			premiumShares: [
				{ vehicleId: 'v1', amount: 120 },
				{ vehicleId: 'v2', amount: 80 }
			]
		});
		const draft = {
			totalCost: '',
			monthlyCost: '100',
			startDate: toDateInputValue(legacy.startDate),
			endDate: toDateInputValue(legacy.endDate)
		};
		const allocations =
			legacy.premiumSplit?.method === 'absolute' ? legacy.premiumSplit.allocations : [];
		expect(splitProblem('absolute', allocations, effectiveTermCost(draft))).toBeDefined();
		expect(draftTermPremium(draft, legacy)).toBe(200);
		expect(splitProblem('absolute', allocations, draftTermPremium(draft, legacy))).toBeUndefined();
	});

	test('a saved term without stored shares, or a new term, prices from the fields', () => {
		const draft = {
			totalCost: '',
			monthlyCost: '100',
			startDate: '2026-03-15',
			endDate: '2026-04-15'
		};
		expect(draftTermPremium(draft, savedTerm({ premiumShares: [] }))).toBe(100);
		expect(draftTermPremium(draft)).toBe(100);
	});

	test('an unchanged day is left out of the update and a changed day sends local noon', () => {
		const saved = '2026-03-15T00:00:00.000Z';
		const shownDay = toDateInputValue(saved);
		expect(changedTermDate(shownDay, saved)).toBeUndefined();
		expect(changedTermDate('2026-03-20', saved)).toBe(dateOnlyToISO('2026-03-20'));
		expect(changedTermDate('2026-03-20')).toBe(dateOnlyToISO('2026-03-20'));
	});

	test('the saved premium is kept only while the dates and costs match the saved term', () => {
		const draft = {
			totalCost: '',
			monthlyCost: '100',
			startDate: '2026-03-15',
			endDate: '2026-04-15'
		};
		expect(keepsSavedPremium(draft, savedTerm())).toBe(true);
		expect(keepsSavedPremium({ ...draft, monthlyCost: '101' }, savedTerm())).toBe(false);
		expect(keepsSavedPremium(draft, savedTerm({ premiumShares: [] }))).toBe(false);
		expect(keepsSavedPremium(draft)).toBe(false);
	});

	test('a saved monthly term totals its billed months even when its booked shares sum higher', () => {
		expect(termFigures(savedTerm())).toStrictEqual({ total: 100, monthly: 100 });
		expect(termPremiumShares(savedTerm({ premiumSplit: null }), ['v1', 'v2'])?.booked).toBe(true);
	});

	test('a saved monthly term whose shares fall short of its billed months keeps the billed premium and its booked shares', () => {
		const term = savedTerm({
			startDate: dateOnlyToISO('2026-03-01'),
			endDate: dateOnlyToISO('2026-09-01'),
			premiumSplit: { method: 'even', vehicleIds: ['v1', 'v2'] },
			premiumShares: [
				{ vehicleId: 'v1', amount: 200 },
				{ vehicleId: 'v2', amount: 200 }
			]
		});
		expect(termFigures(term)).toStrictEqual({ total: 600, monthly: 100 });
		const shown = termPremiumShares(term, ['v1', 'v2']);
		expect(shown?.shares.map(s => s.amount)).toEqual([200, 200]);
		expect(shown?.booked).toBe(true);
		expect(shown?.unassigned).toBeUndefined();
	});

	test('a saved total shows the total the API stores, and its shares add up to it', () => {
		const term = savedTerm({
			totalCost: 1200.01,
			monthlyCost: 150,
			startDate: dateOnlyToISO('2026-01-15'),
			endDate: dateOnlyToISO('2026-07-15'),
			premiumSplit: null,
			premiumShares: [
				{ vehicleId: 'v1', amount: 600.01 },
				{ vehicleId: 'v2', amount: 600 }
			]
		});
		expect(termFigures(term)).toStrictEqual({ total: 1200.01, monthly: 1200.01 / 6 });
		const shown = termPremiumShares(term, ['v1', 'v2'])?.shares ?? [];
		expect(fromMinor(shown.reduce((sum, s) => sum + toMinor(s.amount), 0))).toBe(1200.01);
	});

	test('a saved total is spread over the billed months of its local calendar days', () => {
		const term = savedTerm({
			totalCost: 1200,
			monthlyCost: null,
			startDate: dateOnlyToISO('2026-03-01'),
			endDate: dateOnlyToISO('2026-09-01'),
			premiumShares: [
				{ vehicleId: 'v1', amount: 600 },
				{ vehicleId: 'v2', amount: 600 }
			]
		});
		expect(termBillingMonths(new Date(term.startDate), new Date(term.endDate))).toBe(6);
		expect(termFigures(term)).toStrictEqual({ total: 1200, monthly: 200 });
	});

	test('a saved monthly term without stored shares multiplies out its local billed months', () => {
		const term = savedTerm({
			startDate: dateOnlyToISO('2026-03-01'),
			endDate: dateOnlyToISO('2026-09-01'),
			premiumShares: []
		});
		expect(termFigures(term)).toStrictEqual({ total: 600, monthly: 100 });
	});

	test("a term without its pricing shows no total from one car's stored share", () => {
		const term = savedTerm({
			totalCost: undefined,
			monthlyCost: undefined,
			premiumShares: [{ vehicleId: 'v1', amount: 300 }]
		});
		expect(termFigures(term)).toStrictEqual({ total: null, monthly: null });
	});
});

describe('covered vehicles count as changed only when the set differs', () => {
	test.each([
		[['v1', 'v2'], ['v1', 'v2'], false],
		[['v2', 'v1'], ['v1', 'v2'], false],
		[['v1'], ['v1', 'v2'], true],
		[['v1', 'v3'], ['v1', 'v2'], true],
		[['v1', 'v2', 'v3'], ['v1', 'v2'], true]
	])('%j against saved %j is changed: %s', (selected, saved, changed) => {
		expect(coverageChanged(selected, saved)).toBe(changed);
	});
});

describe('an edit sends only the fields that differ from the loaded term', () => {
	test('unchanged values and blanks that were already empty are left out', () => {
		const saved = savedTerm({ policyNumber: 'OLD-1', agentName: undefined });
		expect(
			termFieldChanges(
				{ policyNumber: 'NEW-2', agentName: null, totalCost: null, monthlyCost: 100 },
				saved
			)
		).toStrictEqual({ policyNumber: 'NEW-2' });
	});

	test('a cleared field is sent as null', () => {
		expect(
			termFieldChanges({ policyNumber: null }, savedTerm({ policyNumber: 'OLD-1' }))
		).toStrictEqual({ policyNumber: null });
	});
});

describe('a saved split loads the per-vehicle shares the term stores', () => {
	const shares = [
		{ vehicleId: 'v1', amount: 130 },
		{ vehicleId: 'v2', amount: 70 }
	];

	test('Fixed $ amounts come from the stored shares', () => {
		const split = {
			method: 'absolute' as const,
			allocations: [
				{ vehicleId: 'v1', amount: 120 },
				{ vehicleId: 'v2', amount: 80 }
			]
		};
		expect(savedSplitDraft(split, shares)).toStrictEqual(shares);
		expect(savedSplitDraft(split, [])).toStrictEqual(split.allocations);
	});

	test('% keeps its percentages and Even has no drafts', () => {
		const allocations = [
			{ vehicleId: 'v1', percentage: 60 },
			{ vehicleId: 'v2', percentage: 40 }
		];
		expect(savedSplitDraft({ method: 'percentage', allocations }, shares)).toStrictEqual(
			allocations
		);
		expect(savedSplitDraft({ method: 'even', vehicleIds: ['v1', 'v2'] }, shares)).toStrictEqual([]);
	});
});

describe.each(FORM_BILLING_CASES)(
	'the fixed split the form accepts for $zone $start -> $end at $monthlyCost a month',
	({ zone, start, end, monthlyCost, months, total, allocations }) => {
		beforeAll(() => {
			process.env['TZ'] = zone;
		});

		const amounts = allocations.map((amount, i) => ({ vehicleId: `v${i + 1}`, amount }));
		const draft = {
			totalCost: '',
			monthlyCost: String(monthlyCost),
			startDate: start,
			endDate: end
		};

		test('counts the billed months and prices the premium the API stores for the same request', () => {
			expect(termBillingMonths(start, end)).toBe(months);
			expect(effectiveTermCost(draft)).toBe(total);
		});

		test('accepts the allocations the API accepts and refuses one more month', () => {
			expect(splitProblem('absolute', amounts, effectiveTermCost(draft))).toBeUndefined();
			expect(splitProblem('absolute', amounts, total + monthlyCost)).toBeDefined();
		});
	}
);
