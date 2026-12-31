import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ratchet } from '../test-helpers/debt-ratchet';
import {
  type StatementCounts,
  SWEEP_COUNTS_ENV,
  SWEEP_SEED_ENV,
  type SweepCounts,
  seedGrowth,
} from '../test-helpers/sweep-counts';

const GROWTH_FACTOR = 10;
const SWEEP_TIMEOUT_MS = 300_000;
const OUTPUT_TAIL = 4000;
const SWEEP_DB = 'sqlite';
const BACKEND = join(import.meta.dir, '../..');
const SWEEP_SUITE = './src/__tests__/query-budgets.test.ts';

const budgets: { expensesPerCar: number; routes: Record<string, unknown> } = await Bun.file(
  join(BACKEND, 'query-budgets.json')
).json();
const debt: { growsWithSeed: Record<string, { issue: string; reason: string }> } = await Bun.file(
  join(BACKEND, 'query-budget-debt.json')
).json();

interface SweepRun {
  expensesPerCar: number;
  exitCode: number | null;
  counts: SweepCounts | null;
  output: string;
}

const countsDir = mkdtempSync(join(tmpdir(), 'query-budget-growth-'));
afterAll(() => rmSync(countsDir, { recursive: true, force: true }));

async function sweepOnSqlite(expensesPerCar: number): Promise<SweepRun> {
  const file = join(countsDir, `counts-${expensesPerCar}.json`);
  const run = Bun.spawn([process.execPath, 'test', '--timeout', '30000', SWEEP_SUITE], {
    cwd: BACKEND,
    env: {
      ...process.env,
      TEST_DB: SWEEP_DB,
      [SWEEP_SEED_ENV]: String(expensesPerCar),
      [SWEEP_COUNTS_ENV]: file,
    },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: SWEEP_TIMEOUT_MS,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const written = Bun.file(file);
  const counts = (await written.exists()) ? ((await written.json()) as SweepCounts) : null;
  return { expensesPerCar, exitCode, counts, output: `${stdout}${stderr}`.slice(-OUTPUT_TAIL) };
}

const base = await sweepOnSqlite(budgets.expensesPerCar);
const larger = await sweepOnSqlite(budgets.expensesPerCar * GROWTH_FACTOR);
const growth = seedGrowth(base.counts?.routes ?? {}, larger.counts?.routes ?? {});

const untracedBudgets = (run: SweepRun) =>
  Object.keys(budgets.routes).filter((key) => !run.counts?.routes[key]);

const failedBudgets = (run: SweepRun) =>
  Object.keys(budgets.routes)
    .map((key) => [key, run.counts?.routes[key]?.status] as const)
    .filter(([, status]) => status !== undefined && status >= 400)
    .map(([key, status]) => `${key}: status ${status}`);

const listed = (changes: Map<string, string>) =>
  [...changes].map(([key, change]) => `  ${key}: ${change}`).join('\n');

for (const run of [base, larger]) {
  test(`the SQLite sweep at ${run.expensesPerCar} expenses per car passes and traces every budgeted route`, () => {
    expect(run.counts?.expensesPerCar, `the sweep wrote no counts:\n${run.output}`).toBe(
      run.expensesPerCar
    );
    expect(run.counts?.db, `the sweep did not run on SQLite:\n${run.output}`).toBe(SWEEP_DB);
    expect(run.exitCode, `the sweep suite failed:\n${run.output}`).toBe(0);
    expect(failedBudgets(run), 'a budget must measure the success path').toEqual([]);
    expect(untracedBudgets(run), `these budgets were not traced:\n${run.output}`).toEqual([]);
  });
}

const fixture = (statements: number, detached = 0): StatementCounts => ({
  statements,
  roundTrips: statements,
  detached,
});

test(`no budgeted route sends fewer or different statements at ${GROWTH_FACTOR}x the seed size`, () => {
  expect(
    [...growth.otherChanges.keys()],
    `These routes changed their statement count between ${base.expensesPerCar} and ` +
      `${larger.expensesPerCar} expenses per car on SQLite without only growing, so their budget ` +
      `only holds at one data size. growsWithSeed cannot excuse them:\n${listed(growth.otherChanges)}`
  ).toEqual([]);
});

ratchet({
  name: `no budgeted route sends more statements at ${GROWTH_FACTOR}x the seed size`,
  scan: () => [...growth.grows.keys()],
  tolerated: Object.keys(debt.growsWithSeed),
  guidance:
    `These routes send more statements at ${larger.expensesPerCar} than at ${base.expensesPerCar} ` +
    `expenses per car on SQLite, so their budget only holds at one data size:\n${listed(growth.grows)}\n` +
    'Batch the per-row statements (docs/conventions/QueryPerformance.md). A route that must grow goes ' +
    'in growsWithSeed in backend/query-budget-debt.json with its reason and issue. Routes:',
  probe: () => {
    const same = { 'GET /a': fixture(2), 'DELETE /b': fixture(3) };
    const keysOf = (larger: Record<string, StatementCounts>) => {
      const { grows, otherChanges } = seedGrowth(same, larger);
      return { grows: [...grows.keys()], otherChanges: [...otherChanges.keys()] };
    };
    expect(keysOf(same)).toEqual({ grows: [], otherChanges: [] });
    expect(keysOf({ ...same, 'DELETE /b': fixture(3, 1) })).toEqual({
      grows: ['DELETE /b'],
      otherChanges: [],
    });
    expect(keysOf({ ...same, 'DELETE /b': fixture(12) })).toEqual({
      grows: ['DELETE /b'],
      otherChanges: [],
    });
    expect(keysOf({ ...same, 'DELETE /b': fixture(2) })).toEqual({
      grows: [],
      otherChanges: ['DELETE /b'],
    });
    expect(keysOf({ ...same, 'DELETE /b': { statements: 4, roundTrips: 2, detached: 0 } })).toEqual(
      {
        grows: [],
        otherChanges: ['DELETE /b'],
      }
    );
    expect(keysOf({ 'GET /a': fixture(2) })).toEqual({ grows: [], otherChanges: ['DELETE /b'] });
  },
});

test('every route allowed to grow with the seed gives a reason and an issue', () => {
  const unexplained = Object.entries(debt.growsWithSeed)
    .filter(([, { issue, reason }]) => !/^#[1-9]\d*$/.test(issue) || !reason?.trim())
    .map(([key]) => key);
  expect(unexplained).toEqual([]);
});
