import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { InsurancePolicy } from '#lib/types/index.ts';
import { dateOnlyToISO, formatDate, toDateInputValue } from '#lib/utils/formatters.ts';
import {
	effectiveTermCost,
	getDaysRemaining,
	hasTermEnded,
	termFigures
} from '#lib/utils/insurance.ts';
import { makePolicy, makeTerm, settle } from './insurance-fixtures.ts';

const getPoliciesForVehicle = vi.fn<(vehicleId: string) => Promise<InsurancePolicy[]>>();

vi.mock('$app/navigation', () => ({ snapshot: vi.fn(), goto: vi.fn() }));
vi.mock('$app/paths', async () => ({
	resolve: (await import('./insurance-fixtures.ts')).resolveRoute
}));
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: {
		getPoliciesForVehicle: (vehicleId: string) => getPoliciesForVehicle(vehicleId),
		getClaims: () => Promise.resolve([])
	}
}));

const PolicyTermCard = (await import('../PolicyTermCard.svelte')).default;
const InsuranceTab = (await import('../InsuranceTab.svelte')).default;

const ORIGINAL_TZ = process.env['TZ'];

const ZONES = [
	{ label: 'UTC+14', zone: 'Pacific/Kiritimati', offsetMinutes: -840, dayCrossingHour: 6 },
	{ label: 'UTC+13', zone: 'Etc/GMT-13', offsetMinutes: -780, dayCrossingHour: 6 },
	{ label: 'UTC+12', zone: 'Etc/GMT-12', offsetMinutes: -720, dayCrossingHour: 6 },
	{ label: 'UTC-11', zone: 'Etc/GMT+11', offsetMinutes: 660, dayCrossingHour: 20 }
];

afterAll(() => {
	if (ORIGINAL_TZ === undefined) {
		delete process.env['TZ'];
	} else {
		process.env['TZ'] = ORIGINAL_TZ;
	}
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe.each(ZONES)(
	'insurance dates in a $label time zone',
	({ zone, offsetMinutes, dayCrossingHour }) => {
		beforeAll(() => {
			process.env['TZ'] = zone;
		});

		test('the time zone pin is in effect', () => {
			expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(offsetMinutes);
		});

		test('a date saved by the forms reads back as the same calendar day', () => {
			const saved = dateOnlyToISO('2026-06-01');
			expect(toDateInputValue(saved)).toBe('2026-06-01');
			expect(formatDate(saved)).toBe('Jun 1, 2026');
		});

		test('a local time on a different UTC day keeps its local day', () => {
			const crossing = new Date(2026, 5, 1, dayCrossingHour, 0).toISOString();
			expect(crossing.slice(0, 10)).not.toBe('2026-06-01');
			expect(toDateInputValue(crossing)).toBe('2026-06-01');
			expect(formatDate(crossing)).toBe('Jun 1, 2026');
			expect(getDaysRemaining(crossing, new Date(2026, 5, 1, 22, 0))).toBe(0);
		});

		test('a term stays current through its end date and ends the next local day', () => {
			const endDate = dateOnlyToISO('2026-06-01');
			expect(getDaysRemaining(endDate, new Date(2026, 5, 1, 23, 30))).toBe(0);
			expect(hasTermEnded({ endDate }, new Date(2026, 5, 1, 23, 30))).toBe(false);
			expect(hasTermEnded({ endDate }, new Date(2026, 5, 2, 0, 30))).toBe(true);
		});

		test('the term card shows the saved end date as the current term on its last day', () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(new Date(2026, 5, 1, 23, 30));
			render(PolicyTermCard, {
				props: {
					term: makeTerm({
						startDate: dateOnlyToISO('2025-06-01'),
						endDate: dateOnlyToISO('2026-06-01')
					}),
					isCurrent: true
				}
			});

			expect(screen.getByText('Current term')).toBeInTheDocument();
			expect(screen.getByText('Jun 1, 2026')).toBeInTheDocument();
		});

		test.each([
			{ startDate: '2026-03-01', endDate: '2026-03-31', total: 100 },
			{ startDate: '2026-03-01', endDate: '2026-04-01', total: 100 },
			{ startDate: '2026-03-01', endDate: '2026-04-02', total: 200 },
			{ startDate: '2025-12-01', endDate: '2026-11-30', total: 1200 },
			{ startDate: '2026-01-31', endDate: '2026-02-28', total: 100 },
			{ startDate: '2025-01-15', endDate: '2025-07-15', total: 600 },
			{ startDate: '2025-03-01', endDate: '2025-09-01', total: 600 },
			{ startDate: '2025-10-01', endDate: '2026-04-01', total: 600 }
		])(
			'a term at 100 a month from $startDate to $endDate costs $total',
			({ startDate, endDate, total }) => {
				expect(effectiveTermCost({ totalCost: '', monthlyCost: '100', startDate, endDate })).toBe(
					total
				);
				const saved = makeTerm({
					startDate: dateOnlyToISO(startDate),
					endDate: dateOnlyToISO(endDate),
					monthlyCost: 100
				});
				expect(termFigures(saved).total).toBe(total);
				expect(termFigures({ ...saved, startDate, endDate }).total).toBe(total);
				expect(termFigures({ ...saved, monthlyCost: undefined, totalCost: total }).monthly).toBe(
					100
				);
			}
		);

		test('the term card bills a monthly-priced term for its months on the calendar', () => {
			render(PolicyTermCard, {
				props: {
					term: makeTerm({
						startDate: dateOnlyToISO('2026-03-01'),
						endDate: dateOnlyToISO('2026-03-31'),
						monthlyCost: 100
					}),
					isCurrent: false
				}
			});

			expect(screen.getAllByText('$100.00')).toHaveLength(2);
			expect(screen.queryByText('$200.00')).not.toBeInTheDocument();
		});

		test.each([
			{ startDate: '2025-01-15', endDate: '2025-07-15', share: 600, text: '$600.00 · $100.00/mo' },
			{ startDate: '2025-10-01', endDate: '2026-04-01', share: 600, text: '$600.00 · $100.00/mo' },
			{ startDate: '2026-03-01', endDate: '2026-04-01', share: 120, text: '$120.00 · $120.00/mo' }
		])(
			"the tab shows this car's share of a $startDate to $endDate term as $text",
			async ({ startDate, endDate, share, text }) => {
				const saved = makeTerm({
					startDate: dateOnlyToISO(startDate),
					endDate: dateOnlyToISO(endDate),
					totalCost: share * 2,
					premiumShares: [
						{ vehicleId: 'v1', amount: share },
						{ vehicleId: 'v2', amount: share }
					]
				});
				for (const term of [saved, { ...saved, startDate, endDate }]) {
					cleanup();
					getPoliciesForVehicle.mockResolvedValue([
						makePolicy({ company: 'Harbor Mutual', terms: [term] })
					]);
					render(InsuranceTab, { props: { vehicleId: 'v1', readOnly: false } });
					await settle();

					const row = screen.getByRole('link', { name: /^Harbor Mutual/ });
					expect(row).toHaveTextContent(`This car's share ${text}`);
				}
			}
		);
	}
);
