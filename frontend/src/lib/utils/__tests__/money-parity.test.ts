import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { evenSplitAmounts } from '#lib/components/expenses/split/SplitConfigEditor.svelte';

interface Cases {
	evenSplits: { currency: string; total: number; vehicles: number; expected: number[] }[];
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

describe('money parity with the backend (shared cases)', () => {
	test.each(CASES.evenSplits)(
		'the even $currency split preview of $total over $vehicles cars is what the API stores',
		({ currency, total, vehicles, expected }) => {
			expect(evenSplitAmounts(total, vehicles, currency)).toEqual(expected);
		}
	);
});
