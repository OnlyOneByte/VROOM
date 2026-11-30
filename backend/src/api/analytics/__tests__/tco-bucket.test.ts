import { describe, expect, test } from 'bun:test';
import { EXPENSE_CATEGORIES } from '../../../db/types';
import { tcoBucket } from '../repository';

describe('tcoBucket', () => {
  test('puts each category in its cost of ownership bucket', () => {
    expect(EXPENSE_CATEGORIES.map((category) => [category, tcoBucket(category, null)])).toEqual([
      ['fuel', 'fuelCost'],
      ['maintenance', 'maintenanceCost'],
      ['financial', 'otherCosts'],
      ['regulatory', 'otherCosts'],
      ['enhancement', 'otherCosts'],
      ['misc', 'otherCosts'],
    ]);
  });

  test('splits financial costs into loan interest and insurance by where they came from', () => {
    expect(tcoBucket('financial', 'financing')).toBe('financingInterest');
    expect(tcoBucket('financial', 'insurance_term')).toBe('insuranceCost');
    expect(tcoBucket('financial', 'manual')).toBe('otherCosts');
    expect(tcoBucket('fuel', 'financing')).toBe('fuelCost');
  });

  test('a category the database holds but the code does not know still counts, as other', () => {
    expect(tcoBucket('tolls', null)).toBe('otherCosts');
  });

  test('names that objects inherit are unknown categories and sources too', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(tcoBucket(name, null)).toBe('otherCosts');
      expect(tcoBucket('financial', name)).toBe('otherCosts');
    }
  });
});
