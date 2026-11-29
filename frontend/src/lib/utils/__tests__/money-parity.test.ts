import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { evenSplitAmounts } from '#lib/components/expenses/split/SplitConfigEditor.svelte';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import type { Expense, VehicleFinancing } from '#lib/types/index.ts';
import { derivePaymentEntries } from '../financing-calculations';

interface Cases {
	evenSplits: { currency: string; total: number; vehicles: number; expected: number[] }[];
	loanBalances: {
		currency: string;
		originalAmount: number;
		apr: number;
		startDate: string;
		payments: { date: string; amount: number }[];
		expectedBalance: number;
	}[];
}

const CASES = JSON.parse(
	readFileSync(
		resolve(
			dirname(fileURLToPath(import.meta.url)),
			'../../../../../backend/src/test-helpers/money-parity-cases.json'
		),
		'utf8'
	)
) as Cases;

function useCurrency(currency: string) {
	vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({
		currencyUnit: currency
	} as NonNullable<typeof settingsStore.settings>);
}

afterEach(() => vi.restoreAllMocks());

describe('money parity with the backend (shared cases)', () => {
	test.each(CASES.evenSplits)(
		'the even $currency split preview of $total over $vehicles cars is what the API stores',
		({ currency, total, vehicles, expected }) => {
			expect(evenSplitAmounts(total, vehicles, currency)).toEqual(expected);
		}
	);

	test.each(CASES.loanBalances)(
		'the Finance tab balance of a $currency loan is the one the API computes',
		({ currency, originalAmount, apr, startDate, payments, expectedBalance }) => {
			useCurrency(currency);
			const financing = {
				financingType: 'loan',
				originalAmount,
				apr,
				startDate,
				paymentAmount: payments[0]?.amount ?? 0
			} as VehicleFinancing;
			const expenses = payments.map(
				(p, i) => ({ id: `p${i}`, amount: p.amount, date: p.date }) as Expense
			);
			const entries = derivePaymentEntries(expenses, financing);
			expect(entries.at(-1)?.remainingBalance).toBe(expectedBalance);
		}
	);
});
