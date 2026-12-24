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

export function mergedLcov(reports: readonly string[]): string {
  const files = new Map<string, Map<number, number>>();
  for (const report of reports) {
    let hits: Map<number, number> | undefined;
    for (const line of report.split('\n')) {
      if (line.startsWith('SF:')) {
        const file = line.slice(3);
        hits = files.get(file) ?? new Map();
        files.set(file, hits);
      } else if (line.startsWith('DA:') && hits) {
        const [lineNumber, count] = line.slice(3).split(',').map(Number);
        hits.set(lineNumber, Math.max(hits.get(lineNumber) ?? 0, count));
      }
    }
  }
  return [...files]
    .map(([file, hits]) => {
      const lines = [...hits].sort(([a], [b]) => a - b);
      const hit = lines.filter(([, count]) => count > 0).length;
      return [
        `SF:${file}`,
        ...lines.map(([lineNumber, count]) => `DA:${lineNumber},${count}`),
        `LF:${lines.length}`,
        `LH:${hit}`,
        'end_of_record',
      ].join('\n');
    })
    .join('\n');
}

export function floorArguments(args: readonly string[]): { files: string[]; floorArg: string } {
  if (args.length < 2) return { files: [args[0] ?? 'coverage/lcov.info'], floorArg: '95' };
  return { files: args.slice(0, -1), floorArg: args.at(-1) as string };
}

export function meetsFloor(coverage: { found: number; percent: number }, floor: number): boolean {
  return coverage.found > 0 && Number.isFinite(coverage.percent) && coverage.percent >= floor;
}

if (import.meta.main) {
  const { files, floorArg } = floorArguments(Bun.argv.slice(2));
  const floor = Number(floorArg);
  const reports = files.map((file) => readFileSync(file, 'utf8'));
  const coverage = lineCoverage(reports.length === 1 ? reports[0] : mergedLcov(reports));
  const shown = Math.floor(coverage.percent * 100) / 100;
  console.log(
    `Line coverage: ${shown.toFixed(2)}% (${coverage.hit} of ${coverage.found} lines). Floor: ${floor}%.`
  );
  if (!meetsFloor(coverage, floor)) {
    console.error(
      `coverage-floor: backend line coverage is below the ${floorArg}% floor, or the report is unreadable. Add tests for the lines this change left uncovered.`
    );
    process.exit(1);
  }
}
