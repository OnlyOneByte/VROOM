#!/usr/bin/env bun

import { readFileSync } from 'node:fs';

export function lineCoverage(lcov: string): { found: number; hit: number; percent: number } {
  let found = 0;
  let hit = 0;
  for (const line of lcov.split('\n')) {
    if (line.startsWith('LF:')) found += Number(line.slice(3));
    else if (line.startsWith('LH:')) hit += Number(line.slice(3));
  }
  return { found, hit, percent: found === 0 ? 0 : (hit / found) * 100 };
}

if (import.meta.main) {
  const [file = 'coverage/lcov.info', floorArg = '95'] = Bun.argv.slice(2);
  const floor = Number(floorArg);
  const { found, hit, percent } = lineCoverage(readFileSync(file, 'utf8'));
  const shown = Math.floor(percent * 100) / 100;
  console.log(`Line coverage: ${shown.toFixed(2)}% (${hit} of ${found} lines). Floor: ${floor}%.`);
  if (found === 0 || Number.isNaN(floor) || percent < floor) {
    console.error(
      `coverage-floor: backend line coverage is below the ${floorArg}% floor. Add tests for the lines this change left uncovered.`
    );
    process.exit(1);
  }
}
