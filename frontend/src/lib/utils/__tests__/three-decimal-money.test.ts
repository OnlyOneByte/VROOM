import { describe, expect, test } from 'vitest';
import type { DriverBalances, Expense, InsuranceTerm, Vehicle } from '#lib/types/index.ts';
import {
	calculateMinimumPayment,
	loanPayment,
	payoffToday
} from '#lib/utils/financing-calculations.ts';
import { termFigures } from '#lib/utils/insurance.ts';
import { canSave, computePlannerState } from '#lib/utils/payment-planner.ts';
import { makeLoan } from '#lib/components/financing/__tests__/financing-fixtures.ts';
import { balancesCsv, balancesText } from '#lib/components/drivers/balances-export.ts';
import {
	buildDisplayRows,
	type GroupRow
} from '#lib/components/expenses/expenses-table/expense-table-rows.ts';

const TERMS = { principal: 30_000, apr: 6, termMonths: 60 };

describe('loan math in the owner’s currency', () => {
	test('the payment rounds to the owner’s minor unit, not the viewer’s', () => {
		expect(loanPayment({ ...TERMS, currency: 'USD' })).toBe(579.98);
		expect(loanPayment({ ...TERMS, currency: 'KWD' })).toBe(579.984);
		expect(loanPayment({ ...TERMS, currency: 'JPY' })).toBe(580);
	});

	test('the minimum payment follows the currency it is given', () => {
		const loan = makeLoan({ originalAmount: 30_000, apr: 6, termMonths: 60 });
		expect(calculateMinimumPayment(loan, 'BHD')).toBe(579.984);
		expect(calculateMinimumPayment(loan, 'USD')).toBe(579.98);
	});

	test('the payoff figure keeps thousandths for a 3-decimal owner', () => {
		const loan = makeLoan({ computedBalance: 1234.567, apr: 7.3, interestMethod: 'daily_simple' });
		const today = new Date(2024, 5, 1, 9);
		expect(payoffToday(loan, '2024-06-01T12:00:00', today, 'OMR')).toBe(1234.567);
		expect(payoffToday(loan, '2024-06-01T12:00:00', today, 'USD')).toBe(1234.57);
	});
});

describe('payment planner tolerance', () => {
	const loan = makeLoan({ originalAmount: 30_000, apr: 6, termMonths: 60 });

	test('five fils below the minimum is below it in KWD but not in USD', () => {
		expect(computePlannerState(loan, 99.995, 100, 100, {}, 'KWD').state).toBe('below-minimum');
		expect(computePlannerState(loan, 99.995, 100, 100, {}, 'USD').state).toBe('at-minimum');
	});

	test('a change of a few fils can be saved', () => {
		expect(canSave(100.003, 100, 100.001, false, 'KWD')).toBe(true);
		expect(canSave(100.003, 100, 100.001, false, 'USD')).toBe(false);
	});
});

describe('insurance term totals', () => {
	test('a monthly premium multiplies out in thousandths', () => {
		const term = {
			startDate: '2024-01-01T12:00:00',
			endDate: '2024-03-01T12:00:00',
			monthlyCost: 10.005,
			totalCost: null
		} as unknown as InsuranceTerm;
		expect(termFigures(term, 'TND').total).toBe(20.01);
		expect(termFigures(term, 'JOD').total).toBeCloseTo(20.01, 3);
	});
});

describe('driver balances', () => {
	const data = {
		drivers: [{ name: 'Sam', owed: 1.235, paid: 0, balance: -1.235 }],
		transfers: [{ fromName: 'Sam', toName: 'Alex', amount: 1.235 }]
	} as unknown as DriverBalances;

	test('copy text and CSV keep all three decimals', () => {
		expect(balancesText(data, 'March', 'KWD')).toContain('1.235');
		expect(balancesCsv(data, 'KWD')).toContain('Sam,1.235,0,-1.235');
		expect(balancesCsv(data, 'USD')).toContain('Sam,1.24,0,-1.24');
	});
});

describe('split group totals', () => {
	test('children are summed at the owner’s scale', () => {
		const vehicles = new Map<string, Vehicle>([
			['v1', { id: 'v1', make: 'A', model: 'B', ownerCurrency: 'BHD' } as Vehicle],
			['v2', { id: 'v2', make: 'C', model: 'D', ownerCurrency: 'BHD' } as Vehicle]
		]);
		const child = (id: string, vehicleId: string, amount: number) =>
			({
				id,
				vehicleId,
				groupId: 'g',
				amount,
				tags: [],
				category: 'fuel',
				date: '2024-03-15T12:00:00.000Z'
			}) as unknown as Expense;
		const rows = buildDisplayRows([child('a', 'v1', 0.001), child('b', 'v2', 0.002)], vehicles, {
			sortBy: 'date',
			sortOrder: 'desc'
		});
		const group = rows.find((r): r is GroupRow => r.type === 'group');
		expect(group?.totalAmount).toBe(0.003);
	});
});
