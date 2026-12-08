import { describe, expect, test } from 'bun:test';
import { tcoBucket } from '../api/analytics/repository';
import { GROUP_CATEGORIES } from '../api/drivers/split';
import { OWNERSHIP_CATEGORIES } from '../api/expenses/repository';
import { EXPENSE_CATEGORIES } from '../db/types';
import SHARED_COST_GROUPS from '../shared-cost-groups.json';

const COST_GROUPS: Record<string, { dashboard: string; tco: string }> = SHARED_COST_GROUPS;

const ownershipInTable = (): string[] =>
  EXPENSE_CATEGORIES.filter((category) => COST_GROUPS[category]?.dashboard === 'ownership');

describe('the shared cost-group table', () => {
  test('names every expense category, in order', () => {
    expect(Object.keys(COST_GROUPS)).toEqual([...EXPENSE_CATEGORIES]);
  });

  test.each([...EXPENSE_CATEGORIES])('%s goes to the TCO bucket the table names', (category) => {
    expect(String(tcoBucket(category, null))).toBe(String(COST_GROUPS[category]?.tco));
  });

  test('the ownership and running split counts the same categories as ownership', () => {
    expect<string[]>([...OWNERSHIP_CATEGORIES]).toEqual(ownershipInTable());
  });

  test('driver cost splitting counts the same categories as ownership', () => {
    expect<string[]>([...GROUP_CATEGORIES.ownership]).toEqual(ownershipInTable());
  });

  test('driver running costs are the rest of the table except upgrades, which stay with the payer', () => {
    const rest = EXPENSE_CATEGORIES.filter((category) => !ownershipInTable().includes(category));
    expect<string[]>([...GROUP_CATEGORIES.running]).toEqual(
      rest.filter((category) => category !== 'enhancement')
    );
  });
});
