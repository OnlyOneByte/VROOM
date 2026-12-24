import { describe, expect, test } from 'vitest';
import { fromBackendExpense } from '../api-transformer';
import type { BackendExpenseResponse } from '#lib/types/index.ts';

const row: BackendExpenseResponse = {
	id: 'e1',
	vehicleId: 'v1',
	userId: 'owner',
	tags: null,
	category: 'fuel',
	expenseAmount: 4200,
	date: '2026-01-01T00:00:00.000Z',
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z'
};

describe('api-transformer former member', () => {
	test('keeps the mark on an expense a deleted account logged', () => {
		expect(fromBackendExpense({ ...row, createdByFormerMember: true }).createdByFormerMember).toBe(
			true
		);
	});

	test('leaves the owner’s own expenses unmarked', () => {
		const own = fromBackendExpense({ ...row, createdByFormerMember: false });
		expect('createdByFormerMember' in own).toBe(false);
		expect('createdByFormerMember' in fromBackendExpense(row)).toBe(false);
	});
});
