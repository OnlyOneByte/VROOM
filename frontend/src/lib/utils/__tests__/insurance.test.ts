import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fc from 'fast-check';
import type { InsuranceTerm, InsurancePolicy } from '#lib/types/index.ts';
import {
	effectiveTermCost,
	getCurrentTerm,
	getDaysRemaining,
	getLatestTerm,
	groupPoliciesByActive,
	isPolicyInForce,
	prefillFromPreviousTerm,
	sortTermsByEndDateDesc,
	splitTermsByToday,
	termBillingMonths,
	termFigures,
	termPremiumShares
} from '#lib/utils/insurance.ts';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

const TERM_BILLING_CASES_PATH = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../../../backend/src/utils/__tests__/term-billing-months.cases.json'
);
const TERM_BILLING_CASES = JSON.parse(readFileSync(TERM_BILLING_CASES_PATH, 'utf8')) as {
	start: string;
	end: string;
	months: number;
}[];

const HOST_ZONE = process.env['TZ'];

function restoreHostZone() {
	if (HOST_ZONE === undefined) delete process.env['TZ'];
	else process.env['TZ'] = HOST_ZONE;
}

const BILLING_ZONES = [
	{ label: 'UTC+13', zone: 'Pacific/Tongatapu' },
	{ label: 'Etc/GMT-13', zone: 'Etc/GMT-13' },
	{ label: 'UTC+14', zone: 'Pacific/Kiritimati' },
	{ label: 'Pacific/Auckland', zone: 'Pacific/Auckland' },
	{ label: 'UTC-11', zone: 'Pacific/Pago_Pago' }
];

let idCounter = 0;

const arbInsuranceTerm: fc.Arbitrary<InsuranceTerm> = fc
	.record({
		startTs: fc.integer({ min: 946684800000, max: 2524608000000 }),
		durationDays: fc.integer({ min: 1, max: 730 }),
		policyNumber: fc.option(fc.string({ minLength: 1, maxLength: 20 }), { nil: undefined }),
		coverageDescription: fc.option(fc.string({ minLength: 1, maxLength: 50 }), {
			nil: undefined
		}),
		deductibleAmount: fc.option(
			fc.double({ min: 1, max: 10000, noNaN: true, noDefaultInfinity: true }),
			{ nil: undefined }
		),
		coverageLimit: fc.option(
			fc.double({ min: 1, max: 1000000, noNaN: true, noDefaultInfinity: true }),
			{ nil: undefined }
		),
		agentName: fc.option(fc.string({ minLength: 1, maxLength: 30 }), { nil: undefined }),
		agentPhone: fc.option(fc.string({ minLength: 1, maxLength: 15 }), { nil: undefined }),
		agentEmail: fc.option(fc.string({ minLength: 1, maxLength: 30 }), { nil: undefined }),
		totalCost: fc.option(fc.double({ min: 0, max: 50000, noNaN: true, noDefaultInfinity: true }), {
			nil: undefined
		}),
		monthlyCost: fc.option(fc.double({ min: 0, max: 5000, noNaN: true, noDefaultInfinity: true }), {
			nil: undefined
		}),
		premiumFrequency: fc.option(fc.constantFrom('monthly', 'quarterly', 'annual'), {
			nil: undefined
		}),
		paymentAmount: fc.option(
			fc.double({ min: 0, max: 5000, noNaN: true, noDefaultInfinity: true }),
			{ nil: undefined }
		)
	})
	.map(({ startTs, durationDays, ...rest }) => {
		idCounter++;
		const startDate = new Date(startTs).toISOString().split('T')[0] as string;
		const endDate = new Date(startTs + durationDays * DAY_MS).toISOString().split('T')[0] as string;
		return {
			id: `term-${idCounter}`,
			policyId: `policy-${idCounter}`,
			startDate,
			endDate,
			...rest,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString()
		};
	});

const arbInsurancePolicy: fc.Arbitrary<InsurancePolicy> = fc
	.record({
		isActive: fc.boolean(),
		terms: fc.array(arbInsuranceTerm, { minLength: 1, maxLength: 5 })
	})
	.map(({ isActive, terms }) => {
		idCounter++;
		return {
			id: `policy-${idCounter}`,
			company: `Company ${idCounter}`,
			isActive,
			terms,
			vehicleIds: [`vehicle-${idCounter}`],
			termVehicleCoverage: [],
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString()
		};
	});

describe('Policy active/inactive grouping', () => {
	test('active group contains only in-force policies', () => {
		fc.assert(
			fc.property(fc.array(arbInsurancePolicy, { minLength: 0, maxLength: 20 }), policies => {
				const now = new Date();
				const { active } = groupPoliciesByActive(policies, now);
				for (const policy of active) {
					expect(isPolicyInForce(policy, now)).toBe(true);
				}
			}),
			{ numRuns: 100 }
		);
	});

	test('inactive group contains every deactivated or expired policy', () => {
		fc.assert(
			fc.property(fc.array(arbInsurancePolicy, { minLength: 0, maxLength: 20 }), policies => {
				const now = new Date();
				const { inactive } = groupPoliciesByActive(policies, now);
				for (const policy of inactive) {
					expect(isPolicyInForce(policy, now)).toBe(false);
				}
			}),
			{ numRuns: 100 }
		);
	});

	test('total count of active + inactive equals input count', () => {
		fc.assert(
			fc.property(fc.array(arbInsurancePolicy, { minLength: 0, maxLength: 20 }), policies => {
				const { active, inactive } = groupPoliciesByActive(policies);
				expect(active.length + inactive.length).toBe(policies.length);
			}),
			{ numRuns: 100 }
		);
	});
});

describe('Expiration alert computation', () => {
	test('getDaysRemaining is within a day of ceil((endDate - now) / dayMs)', () => {
		fc.assert(
			fc.property(fc.integer({ min: -365, max: 365 }), offsetDays => {
				const now = new Date();
				const endDate = new Date(now.getTime() + offsetDays * DAY_MS);
				const endDateStr = endDate.toISOString();

				const result = getDaysRemaining(endDateStr);
				const expected = Math.ceil((endDate.getTime() - now.getTime()) / DAY_MS);

				expect(Math.abs(result - expected)).toBeLessThanOrEqual(1);
			}),
			{ numRuns: 100 }
		);
	});
});

describe('Term history ordering', () => {
	test('sortTermsByEndDateDesc returns terms in descending endDate order', () => {
		fc.assert(
			fc.property(fc.array(arbInsuranceTerm, { minLength: 0, maxLength: 20 }), terms => {
				const sorted = sortTermsByEndDateDesc(terms);
				expect(sorted.length).toBe(terms.length);
				for (let i = 1; i < sorted.length; i++) {
					const prev = sorted[i - 1] as InsuranceTerm;
					const curr = sorted[i] as InsuranceTerm;
					expect(new Date(prev.endDate).getTime()).toBeGreaterThanOrEqual(
						new Date(curr.endDate).getTime()
					);
				}
			}),
			{ numRuns: 100 }
		);
	});

	test('sortTermsByEndDateDesc preserves all elements', () => {
		fc.assert(
			fc.property(fc.array(arbInsuranceTerm, { minLength: 0, maxLength: 20 }), terms => {
				const sorted = sortTermsByEndDateDesc(terms);
				const inputIds = terms.map(t => t.id).sort();
				const sortedIds = sorted.map(t => t.id).sort();
				expect(sortedIds).toEqual(inputIds);
			}),
			{ numRuns: 100 }
		);
	});
});

describe('Renew pre-fill from previous term', () => {
	test('prefillFromPreviousTerm copies flat fields from the term', () => {
		fc.assert(
			fc.property(arbInsuranceTerm, term => {
				const prefilled = prefillFromPreviousTerm(term);

				expect(prefilled.policyNumber).toEqual(term.policyNumber);
				expect(prefilled.coverageDescription).toEqual(term.coverageDescription);
				expect(prefilled.totalCost).toEqual(term.totalCost);
				expect(prefilled.monthlyCost).toEqual(term.monthlyCost);
			}),
			{ numRuns: 100 }
		);
	});

	test('getLatestTerm returns the term with the max endDate', () => {
		fc.assert(
			fc.property(fc.array(arbInsuranceTerm, { minLength: 1, maxLength: 10 }), terms => {
				const latest = getLatestTerm(terms);
				expect(latest).toBeDefined();

				for (const term of terms) {
					expect(new Date(latest!.endDate).getTime()).toBeGreaterThanOrEqual(
						new Date(term.endDate).getTime()
					);
				}
			}),
			{ numRuns: 100 }
		);
	});

	test('getLatestTerm: on an equal-endDate tie the FIRST term wins (the load-bearing `>`, not `>=`)', () => {
		const base = {
			policyId: 'policy-1',
			startDate: '2024-01-01',
			endDate: '2024-12-31',
			createdAt: '2024-01-01T00:00:00.000Z',
			updatedAt: '2024-01-01T00:00:00.000Z'
		};
		const termA: InsuranceTerm = { ...base, id: 'term-A', policyNumber: 'POL-A' };
		const termB: InsuranceTerm = { ...base, id: 'term-B', policyNumber: 'POL-B' };

		expect(getLatestTerm([termA, termB])?.id).toBe('term-A');
		expect(getLatestTerm([termB, termA])?.id).toBe('term-B');
	});
});

describe('term premium matches what the API charges', () => {
	beforeAll(() => {
		process.env['TZ'] = 'UTC';
	});

	afterAll(restoreHostZone);

	test('the shared case table has rows', () => {
		expect(TERM_BILLING_CASES.length).toBeGreaterThan(0);
	});

	test.each(TERM_BILLING_CASES)(
		'$start -> $end is $months billed months',
		({ start, end, months }) => {
			expect(termBillingMonths(new Date(start), new Date(end))).toBe(months);
		}
	);

	test('a monthly-only term costs the monthly cost times its billed months', () => {
		expect(
			effectiveTermCost({
				totalCost: '',
				monthlyCost: '100.01',
				startDate: '2026-03-15',
				endDate: '2026-09-15'
			})
		).toBe(600.06);
	});

	test('a total cost takes precedence over the monthly cost', () => {
		expect(
			effectiveTermCost({
				totalCost: '1300',
				monthlyCost: '100',
				startDate: '2024-01-01',
				endDate: '2025-01-01'
			})
		).toBe(1300);
	});

	test('a monthly cost without an end date has no premium yet', () => {
		expect(
			effectiveTermCost({
				totalCost: '0',
				monthlyCost: '100',
				startDate: '2024-01-01',
				endDate: ''
			})
		).toBe(0);
	});
});

describe.each(BILLING_ZONES)('billed months in a $label time zone', ({ zone }) => {
	beforeAll(() => {
		process.env['TZ'] = zone;
	});

	afterAll(restoreHostZone);

	test.each(TERM_BILLING_CASES)(
		'$start -> $end entered as calendar days is $months billed months',
		({ start, end, months }) => {
			const startDay = new Date(dateOnlyToISO(start.slice(0, 10)));
			const endDay = new Date(dateOnlyToISO(end.slice(0, 10)));
			expect(termBillingMonths(startDay, endDay)).toBe(months);
		}
	);

	test.each(TERM_BILLING_CASES)(
		'the form bills 100 per month from $start to $end as $months months, like the backend',
		({ start, end, months }) => {
			expect(
				effectiveTermCost({
					totalCost: '',
					monthlyCost: '100',
					startDate: start.slice(0, 10),
					endDate: end.slice(0, 10)
				})
			).toBe(months * 100);
		}
	);

	test('a month-start term is not billed an extra month', () => {
		const start = new Date(dateOnlyToISO('2026-03-01'));
		const end = new Date(dateOnlyToISO('2026-04-01'));
		expect(termBillingMonths(start, end)).toBe(1);
	});

	test('a 100 per month term from 2025-01-15 to 2025-07-15 costs 600', () => {
		expect(
			effectiveTermCost({
				totalCost: '',
				monthlyCost: '100',
				startDate: '2025-01-15',
				endDate: '2025-07-15'
			})
		).toBe(600);
	});

	test.each([
		['2026-03-15', '2026-09-15'],
		['2026-07-01', '2027-01-01']
	])('the form preview bills %s -> %s for six months', (startDate, endDate) => {
		expect(effectiveTermCost({ totalCost: '', monthlyCost: '100.01', startDate, endDate })).toBe(
			600.06
		);
	});

	test('a saved term splits its cost over its calendar months', () => {
		const term: InsuranceTerm = {
			id: 't',
			policyId: 'p',
			startDate: dateOnlyToISO('2026-01-01'),
			endDate: dateOnlyToISO('2027-01-01'),
			monthlyCost: 100,
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		};
		expect(termFigures(term, 'USD')).toEqual({ total: 1200, monthly: 100 });
		expect(termFigures({ ...term, monthlyCost: null, totalCost: 1200 })).toEqual({
			total: 1200,
			monthly: 100
		});
	});
});

describe('splitTermsByToday', () => {
	const NOW = new Date(2026, 10, 23, 12);
	const t = (id: string, startDate: string, endDate: string): InsuranceTerm => ({
		id,
		policyId: 'p',
		startDate,
		endDate,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z'
	});
	const ids = (terms: InsuranceTerm[]) => terms.map(term => term.id);

	test('no terms shows nothing', () => {
		expect(splitTermsByToday([], NOW)).toEqual({
			shown: undefined,
			startsLater: false,
			upcoming: undefined,
			others: []
		});
	});

	test('every term ended: the latest one is shown and the rest are others, newest first', () => {
		const split = splitTermsByToday(
			[t('a', '2025-01-01', '2025-07-01'), t('b', '2025-07-01', '2026-01-01')],
			NOW
		);
		expect(split.shown?.id).toBe('b');
		expect(split.startsLater).toBe(false);
		expect(split.upcoming).toBeUndefined();
		expect(ids(split.others)).toEqual(['a']);
	});

	test('only future terms: the earliest is shown, starting later, and the next one is upcoming', () => {
		const split = splitTermsByToday(
			[t('late', '2027-07-24', '2028-01-24'), t('soon', '2027-01-24', '2027-07-24')],
			NOW
		);
		expect(split.shown?.id).toBe('soon');
		expect(split.startsLater).toBe(true);
		expect(split.upcoming?.id).toBe('late');
		expect(ids(split.others)).toEqual(['late']);
	});

	test('a term ending today is still in force', () => {
		const split = splitTermsByToday([t('ends', '2026-05-23', '2026-11-23')], NOW);
		expect(split.shown?.id).toBe('ends');
		expect(split.startsLater).toBe(false);
	});

	test('on the day one term ends and the next starts, the new one is shown and the old one is kept in others', () => {
		const split = splitTermsByToday(
			[t('old', '2026-05-23', '2026-11-23'), t('new', '2026-11-23', '2027-05-23')],
			NOW
		);
		expect(split.shown?.id).toBe('new');
		expect(ids(split.others)).toEqual(['old']);
	});

	test('every term other than the shown one is in others, so none goes missing', () => {
		const terms = [
			t('past', '2026-01-26', '2026-07-26'),
			t('now', '2026-07-26', '2027-01-24'),
			t('next', '2027-01-24', '2027-07-24'),
			t('after', '2027-07-24', '2028-01-24')
		];
		const split = splitTermsByToday(terms, NOW);
		expect(split.shown?.id).toBe('now');
		expect(split.upcoming?.id).toBe('next');
		expect(ids(split.others)).toEqual(['after', 'next', 'past']);
	});
});

describe('getCurrentTerm', () => {
	const now = new Date('2026-06-01T12:00:00.000Z');
	const term = (id: string, startDate: string, endDate: string) =>
		({ id, startDate, endDate }) as InsuranceTerm;
	const past = term('past', '2025-01-01T12:00:00.000Z', '2026-01-01T12:00:00.000Z');
	const inForce = term('now', '2026-01-01T12:00:00.000Z', '2026-12-01T12:00:00.000Z');
	const renewal = term('next', '2026-12-01T12:00:00.000Z', '2027-06-01T12:00:00.000Z');

	test('picks the term in force today over a later renewal', () => {
		expect(getCurrentTerm([past, renewal, inForce], now)?.id).toBe('now');
	});

	test('with none in force, picks the term the term list highlights', () => {
		const later = term('later', '2027-06-01T12:00:00.000Z', '2027-12-01T12:00:00.000Z');
		const terms = [past, later, renewal];
		expect(getCurrentTerm(terms, now)?.id).toBe('next');
		expect(getCurrentTerm(terms, now)).toBe(splitTermsByToday(terms, now).shown);
		expect(getCurrentTerm([past], now)?.id).toBe('past');
		expect(getCurrentTerm([], now)).toBeUndefined();
	});
});

describe('termPremiumShares', () => {
	const base: InsuranceTerm = {
		id: 't',
		policyId: 'p',
		startDate: '2026-01-01T12:00:00.000Z',
		endDate: '2027-01-01T12:00:00.000Z',
		totalCost: 1000,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z'
	};
	const amounts = (term: InsuranceTerm) =>
		termPremiumShares(term, ['a', 'b'])?.shares.map(s => s.amount);

	test('an even split shares the premium to the cent', () => {
		expect(amounts({ ...base, totalCost: 100.01, premiumSplit: null })).toEqual([50.01, 50]);
		expect(termPremiumShares({ ...base, premiumSplit: null }, ['a', 'b'])?.custom).toBe(false);
	});

	test('a custom split shows exactly what each vehicle was charged', () => {
		const pct = {
			method: 'percentage' as const,
			allocations: [
				{ vehicleId: 'a', percentage: 50 },
				{ vehicleId: 'b', percentage: 50 }
			]
		};
		const premiumShares = [
			{ vehicleId: 'b', amount: 500.01 },
			{ vehicleId: 'a', amount: 500 }
		];
		const term = { ...base, totalCost: 1000.01, premiumSplit: pct, premiumShares };
		expect(amounts(term)).toEqual([500, 500.01]);
		expect(termPremiumShares(term, ['a', 'b'])?.custom).toBe(true);
		expect(amounts({ ...base, premiumSplit: pct })).toBeUndefined();
	});

	test('nothing to show for one vehicle, no premium, or a viewer without split data', () => {
		expect(termPremiumShares({ ...base, premiumSplit: null }, ['a'])).toBeUndefined();
		expect(amounts({ ...base, totalCost: null, premiumSplit: null })).toBeUndefined();
		expect(amounts(base)).toBeUndefined();
	});
});
