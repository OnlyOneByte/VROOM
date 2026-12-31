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
  counts: SweepCounts | null;
  output: string;
}

const countsDir = mkdtempSync(join(tmpdir(), 'query-budget-growth-'));
afterAll(() => rmSync(countsDir, { recursive: true, force: true }));

async function sweepOnSqlite(expensesPerCar: number): Promise<SweepRun> {
  const file = join(countsDir, `counts-${expensesPerCar}.json`);
  const env: Record<string, string | undefined> = {
    ...process.env,
    [SWEEP_SEED_ENV]: String(expensesPerCar),
    [SWEEP_COUNTS_ENV]: file,
  };
  delete env.TEST_DB;
  const run = Bun.spawn([process.execPath, 'test', '--timeout', '30000', SWEEP_SUITE], {
    cwd: BACKEND,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: SWEEP_TIMEOUT_MS,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const written = Bun.file(file);
  const counts = (await written.exists()) ? ((await written.json()) as SweepCounts) : null;
  return { expensesPerCar, counts, output: `${stdout}${stderr}`.slice(-OUTPUT_TAIL) };
}

const base = await sweepOnSqlite(budgets.expensesPerCar);
const larger = await sweepOnSqlite(budgets.expensesPerCar * GROWTH_FACTOR);
const growth = seedGrowth(base.counts?.routes ?? {}, larger.counts?.routes ?? {});

const untracedBudgets = (run: SweepRun) =>
  Object.keys(budgets.routes).filter((key) => !run.counts?.routes[key]);

for (const run of [base, larger]) {
  test(`the SQLite sweep at ${run.expensesPerCar} expenses per car traces every budgeted route`, () => {
    expect(run.counts?.expensesPerCar, `the sweep wrote no counts:\n${run.output}`).toBe(
      run.expensesPerCar
    );
    expect(untracedBudgets(run), `these budgets were not traced:\n${run.output}`).toEqual([]);
  });
}

const fixture = (statements: number): StatementCounts => ({
  statements,
  roundTrips: statements,
  detached: 0,
});

ratchet({
  name: `no budgeted route sends more or fewer statements at ${GROWTH_FACTOR}x the seed size`,
  scan: () => [...growth.keys()],
  tolerated: Object.keys(debt.growsWithSeed),
  guidance:
    `These routes change their statement count between ${base.expensesPerCar} and ` +
    `${larger.expensesPerCar} expenses per car on SQLite, so their budget only holds at one data size:\n` +
    `${[...growth].map(([key, change]) => `  ${key}: ${change}`).join('\n')}\n` +
    'Batch the per-row statements (docs/conventions/QueryPerformance.md). A route that must grow goes ' +
    'in growsWithSeed in backend/query-budget-debt.json with its reason and issue. Routes:',
  probe: () => {
    const same = { 'GET /a': fixture(2), 'DELETE /b': fixture(3) };
    expect([...seedGrowth(same, same).keys()]).toEqual([]);
    const grown = { 'GET /a': fixture(2), 'DELETE /b': { ...fixture(3), detached: 1 } };
    expect([...seedGrowth(same, grown).keys()]).toEqual(['DELETE /b']);
    expect([...seedGrowth(same, { 'GET /a': fixture(2) }).keys()]).toEqual(['DELETE /b']);
    expect([...seedGrowth(same, { ...same, 'DELETE /b': fixture(12) }).keys()]).toEqual([
      'DELETE /b',
    ]);
  },
});

test('every route allowed to grow with the seed gives a reason and an issue', () => {
  const unexplained = Object.entries(debt.growsWithSeed)
    .filter(([, { issue, reason }]) => !/^#[1-9]\d*$/.test(issue) || !reason?.trim())
    .map(([key]) => key);
  expect(unexplained).toEqual([]);
});
