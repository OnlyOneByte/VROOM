import { describe, expect, test } from 'bun:test';
import { createSplitExpenseSchema, splitConfigSchema, updateSplitSchema } from '../validation';

const baseCreate = {
  category: 'maintenance',
  date: '2024-03-15T00:00:00.000Z',
  totalAmount: 100,
};

describe('splitConfigSchema — discriminated union shape', () => {
  test('accepts each method with valid allocations', () => {
    expect(splitConfigSchema.safeParse({ method: 'even', vehicleIds: ['v1', 'v2'] }).success).toBe(
      true
    );
    expect(
      splitConfigSchema.safeParse({
        method: 'absolute',
        allocations: [{ vehicleId: 'v1', amount: 50 }],
      }).success
    ).toBe(true);
    expect(
      splitConfigSchema.safeParse({
        method: 'percentage',
        allocations: [{ vehicleId: 'v1', percentage: 100 }],
      }).success
    ).toBe(true);
  });

  test('rejects an empty vehicle/allocation list and an unknown method', () => {
    expect(splitConfigSchema.safeParse({ method: 'even', vehicleIds: [] }).success).toBe(false);
    expect(splitConfigSchema.safeParse({ method: 'absolute', allocations: [] }).success).toBe(
      false
    );
    expect(splitConfigSchema.safeParse({ method: 'bogus', vehicleIds: ['v1'] }).success).toBe(
      false
    );
    expect(
      splitConfigSchema.safeParse({
        method: 'percentage',
        allocations: [{ vehicleId: 'v1', percentage: 150 }],
      }).success
    ).toBe(false);
  });
});

describe('createSplitExpenseSchema — percentage-sum refinement (must total 100)', () => {
  test('accepts percentages that sum to 100', () => {
    const r = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      splitConfig: {
        method: 'percentage',
        allocations: [
          { vehicleId: 'v1', percentage: 60 },
          { vehicleId: 'v2', percentage: 40 },
        ],
      },
    });
    expect(r.success).toBe(true);
  });

  test('rejects percentages that do NOT sum to 100', () => {
    const r = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      splitConfig: {
        method: 'percentage',
        allocations: [
          { vehicleId: 'v1', percentage: 60 },
          { vehicleId: 'v2', percentage: 30 },
        ],
      },
    });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.issues.some((i) => i.message === 'Percentages must sum to 100')).toBe(true);
    }
  });

  test.each([
    [[33.333, 33.333, 33.333], true],
    [[49.9995, 49.9995], true],
    [[49.99, 50], false],
    [[50.01, 50], false],
  ])('%j sums to 100 only if it rounds to 100.00%: %p', (percentages, valid) => {
    const r = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      splitConfig: {
        method: 'percentage',
        allocations: percentages.map((percentage, i) => ({ vehicleId: `v${i}`, percentage })),
      },
    });
    expect(r.success).toBe(valid);
  });
});

describe('createSplitExpenseSchema — absolute-sum refinement (must equal totalAmount)', () => {
  test('accepts absolute allocations that sum to totalAmount', () => {
    const r = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      totalAmount: 100,
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: 'v1', amount: 70 },
          { vehicleId: 'v2', amount: 30 },
        ],
      },
    });
    expect(r.success).toBe(true);
  });

  test('rejects absolute allocations that do NOT sum to totalAmount', () => {
    const r = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      totalAmount: 100,
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: 'v1', amount: 70 },
          { vehicleId: 'v2', amount: 20 },
        ],
      },
    });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(
        r.error.issues.some((i) => i.message === 'Absolute allocations must sum to total amount')
      ).toBe(true);
    }
  });
});

describe('createSplitExpenseSchema — source fields are both-or-neither', () => {
  test('accepts both source fields present (financing), or both absent', () => {
    const both = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      splitConfig: { method: 'even', vehicleIds: ['v1'] },
      sourceType: 'financing',
      sourceId: 'fin-1',
    });
    expect(both.success).toBe(true);

    const neither = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      splitConfig: { method: 'even', vehicleIds: ['v1'] },
    });
    expect(neither.success).toBe(true);
  });

  test('rejects a non-financing sourceType (reminder / insurance_term / arbitrary string)', () => {
    for (const sourceType of ['reminder', 'insurance_term', 'manual', 'anything']) {
      const r = createSplitExpenseSchema.safeParse({
        ...baseCreate,
        splitConfig: { method: 'even', vehicleIds: ['v1'] },
        sourceType,
        sourceId: 'x-1',
      });
      expect(r.success, `sourceType '${sourceType}' must be rejected`).toBe(false);
    }
  });

  test('rejects exactly one source field (type without id, or id without type)', () => {
    const typeOnly = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      splitConfig: { method: 'even', vehicleIds: ['v1'] },
      sourceType: 'reminder',
    });
    expect(typeOnly.success).toBe(false);

    const idOnly = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      splitConfig: { method: 'even', vehicleIds: ['v1'] },
      sourceId: 'rem-1',
    });
    expect(idOnly.success).toBe(false);
  });
});

describe('createSplitExpenseSchema — tags reject the CSV separator', () => {
  const splitBase = {
    ...baseCreate,
    splitConfig: { method: 'even' as const, vehicleIds: ['v1', 'v2'] },
  };

  test('a tag containing a semicolon is rejected', () => {
    const r = createSplitExpenseSchema.safeParse({ ...splitBase, tags: ['road; trip'] });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(
        r.error.issues.some((i) => i.message === 'Tag cannot contain a semicolon or comma')
      ).toBe(true);
    }
  });

  test('a tag containing a comma is rejected', () => {
    const r = createSplitExpenseSchema.safeParse({ ...splitBase, tags: ['errand,grocery'] });
    expect(r.success).toBe(false);
  });

  test('an empty tag is rejected (min(1), like the regular boundary)', () => {
    expect(createSplitExpenseSchema.safeParse({ ...splitBase, tags: [''] }).success).toBe(false);
  });

  test('separator-free tags still pass (control)', () => {
    const r = createSplitExpenseSchema.safeParse({
      ...splitBase,
      tags: ['road trip', 'business'],
    });
    expect(r.success).toBe(true);
  });
});

describe('updateSplitSchema — shares the same refinement', () => {
  test('absolute-sum refinement applies; totalAmount optional means the absolute check is skipped when omitted', () => {
    const mismatch = updateSplitSchema.safeParse({
      totalAmount: 100,
      splitConfig: { method: 'absolute', allocations: [{ vehicleId: 'v1', amount: 50 }] },
    });
    expect(mismatch.success).toBe(false);

    const skipped = updateSplitSchema.safeParse({
      splitConfig: { method: 'absolute', allocations: [{ vehicleId: 'v1', amount: 50 }] },
    });
    expect(skipped.success).toBe(true);
  });

  test.each([
    [[900_000, 900_000], false],
    [[0, 0], false],
    [[500_000, 500_000], true],
  ])('a Fixed $ update with no totalAmount caps the summed total: %j', (amounts, valid) => {
    const r = updateSplitSchema.safeParse({
      splitConfig: {
        method: 'absolute',
        allocations: amounts.map((amount, i) => ({ vehicleId: `v${i}`, amount })),
      },
    });
    expect(r.success).toBe(valid);
    if (!r.success) {
      expect(r.error.issues[0]?.message).toBe(
        'The split total must be more than 0 and at most 1000000'
      );
    }
  });

  test('percentage-sum refinement still applies on update', () => {
    const r = updateSplitSchema.safeParse({
      splitConfig: { method: 'percentage', allocations: [{ vehicleId: 'v1', percentage: 90 }] },
    });
    expect(r.success).toBe(false);
  });
});

describe('split totalAmount is converted to integer thousandths', () => {
  test('a totalAmount finer than a thousandth is rejected on create', () => {
    const r = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      splitConfig: { method: 'even', vehicleIds: ['v1', 'v2'] },
      totalAmount: 100.0005,
    });
    expect(r.success).toBe(false);
  });

  test('a totalAmount finer than a thousandth is rejected on update too', () => {
    const r = updateSplitSchema.safeParse({
      splitConfig: { method: 'even', vehicleIds: ['v1', 'v2'] },
      totalAmount: 49.9999,
    });
    expect(r.success).toBe(false);
  });

  test.each([
    [100.0, 100_000],
    [100.005, 100_005],
  ])('a clean totalAmount %p converts to its exact thousandths %p', (totalAmount, parsed) => {
    const r = createSplitExpenseSchema.safeParse({
      ...baseCreate,
      splitConfig: { method: 'even', vehicleIds: ['v1', 'v2'] },
      totalAmount,
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.totalAmount).toBe(parsed);
  });
});
