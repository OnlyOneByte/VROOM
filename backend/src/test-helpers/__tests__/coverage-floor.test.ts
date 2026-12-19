import { describe, expect, test } from 'bun:test';
import { lineCoverage } from '../coverage-floor';

describe('lineCoverage', () => {
  test('weights every file by its line count', () => {
    const lcov = [
      'SF:src/big.ts',
      'FNF:4',
      'FNH:4',
      'LF:90',
      'LH:90',
      'end_of_record',
      'SF:src/small.ts',
      'FNF:2',
      'FNH:1',
      'LF:10',
      'LH:5',
      'end_of_record',
    ].join('\n');
    expect(lineCoverage(lcov)).toEqual({ found: 100, hit: 95, percent: 95 });
  });

  test('an empty report has no lines and zero coverage', () => {
    expect(lineCoverage('')).toEqual({ found: 0, hit: 0, percent: 0 });
  });
});
