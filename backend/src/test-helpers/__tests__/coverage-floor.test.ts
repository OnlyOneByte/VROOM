import { describe, expect, test } from 'bun:test';
import { floorArguments, lineCoverage, meetsFloor, mergedLcov } from '../coverage-floor';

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

describe('mergedLcov', () => {
  const sqliteRun = [
    'SF:src/shared.ts',
    'DA:1,3',
    'DA:2,0',
    'DA:3,0',
    'LF:3',
    'LH:1',
    'end_of_record',
    'SF:src/sqlite-only.ts',
    'DA:1,1',
    'DA:2,0',
    'LF:2',
    'LH:1',
    'end_of_record',
  ].join('\n');
  const postgresRun = [
    'SF:src/shared.ts',
    'DA:1,0',
    'DA:2,4',
    'DA:3,0',
    'LF:3',
    'LH:1',
    'end_of_record',
    'SF:src/postgres-only.ts',
    'DA:1,2',
    'LF:1',
    'LH:1',
    'end_of_record',
  ].join('\n');

  test('counts a line once, as hit when any run hit it', () => {
    expect(lineCoverage(mergedLcov([sqliteRun, postgresRun]))).toEqual({
      found: 6,
      hit: 4,
      percent: (4 / 6) * 100,
    });
  });

  test('keeps the files that only one run loaded', () => {
    const merged = mergedLcov([sqliteRun, postgresRun]);
    expect(merged).toContain('SF:src/sqlite-only.ts');
    expect(merged).toContain('SF:src/postgres-only.ts');
  });

  test('one report keeps its own totals', () => {
    expect(lineCoverage(mergedLcov([sqliteRun]))).toEqual(lineCoverage(sqliteRun));
  });
});

describe('floorArguments', () => {
  test('defaults to the one lcov report and the 95% floor', () => {
    expect(floorArguments([])).toEqual({ files: ['coverage/lcov.info'], floorArg: '95' });
    expect(floorArguments(['a/lcov.info'])).toEqual({ files: ['a/lcov.info'], floorArg: '95' });
  });

  test('takes the floor last, after every report', () => {
    expect(floorArguments(['a/lcov.info', '0'])).toEqual({ files: ['a/lcov.info'], floorArg: '0' });
    expect(floorArguments(['a/lcov.info', 'b/lcov.info', '95'])).toEqual({
      files: ['a/lcov.info', 'b/lcov.info'],
      floorArg: '95',
    });
  });
});

describe('meetsFloor', () => {
  test('passes at or above the floor and fails below it', () => {
    expect(meetsFloor({ found: 100, percent: 95 }, 95)).toBe(true);
    expect(meetsFloor({ found: 100, percent: 94.99 }, 95)).toBe(false);
  });

  test('fails closed on an empty or unreadable report, or a bad floor', () => {
    expect(meetsFloor({ found: 0, percent: 0 }, 0)).toBe(false);
    expect(meetsFloor(lineCoverage('LF:abc\nLH:5'), 95)).toBe(false);
    expect(meetsFloor({ found: 100, percent: 99 }, Number.NaN)).toBe(false);
  });
});
