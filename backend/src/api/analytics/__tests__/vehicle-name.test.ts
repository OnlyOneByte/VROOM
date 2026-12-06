import { describe, expect, test } from 'bun:test';
import { vehicleName } from '../vehicle-scope';

describe('analytics vehicle names', () => {
  const car = { year: 2020, make: 'Toyota', model: 'Camry' };

  test('a nicknamed car is called by its nickname alone', () => {
    expect(vehicleName({ ...car, nickname: 'Daily Driver' })).toBe('Daily Driver');
  });

  test('a car with no nickname is called by year, make and model', () => {
    expect(vehicleName({ ...car, nickname: null })).toBe('2020 Toyota Camry');
    expect(vehicleName({ ...car, nickname: '' })).toBe('2020 Toyota Camry');
  });
});
