import { expect, test } from 'bun:test';
import { isPublicRule, ROUTE_PERMISSIONS } from '../permissions/route-map';
import { countRatchet, ratchet } from '../test-helpers/debt-ratchet';
import { BUDGETED_KEYS, TRACED_PUBLIC_KEYS } from '../test-helpers/route-sweep';

type Budget = { sqlite: number; postgres: number; detached: number };
type Routes = Record<string, Budget>;

const POSTGRES_LIMIT = 3;

const PUBLIC_ROUTES_AWAITING_BUDGET: readonly string[] = ['GET /api/v1/calendar/feed/:file'];

const { routes }: { routes: Routes } = await Bun.file(
  `${import.meta.dir}/../../query-budgets.json`
).json();
const debt: {
  overBudget: Record<string, { issue: string; postgres: number }>;
  unbudgeted: string[];
} = await Bun.file(`${import.meta.dir}/../../query-budget-debt.json`).json();

const unbudgeted = (keys: readonly string[], budgeted: Routes) =>
  keys.filter((key) => !budgeted[key]);

const overLimit = (budgeted: Routes) =>
  new Map(
    Object.entries(budgeted)
      .filter(([, budget]) => budget.postgres > POSTGRES_LIMIT)
      .map(([key, budget]) => [key, budget.postgres])
  );

const fixture = (postgres: number): Budget => ({ sqlite: postgres, postgres, detached: 0 });

ratchet({
  name: 'every signed-in route and traced public route has a round-trip budget',
  scan: () => unbudgeted(BUDGETED_KEYS, routes),
  tolerated: [...debt.unbudgeted, ...PUBLIC_ROUTES_AWAITING_BUDGET],
  guidance:
    'These routes have no entry in backend/query-budgets.json. Measure them and add a budget ' +
    '(docs/conventions/QueryPerformance.md); the unbudgeted list in backend/query-budget-debt.json and ' +
    'PUBLIC_ROUTES_AWAITING_BUDGET only shrink:',
  probe: () => {
    expect(unbudgeted(['GET /a', 'GET /b'], { 'GET /a': fixture(2) })).toEqual(['GET /b']);
  },
});

countRatchet({
  name: `Postgres round-trip budgets stay at ${POSTGRES_LIMIT} or fewer`,
  scan: () => overLimit(routes),
  tolerated: Object.fromEntries(
    Object.entries(debt.overBudget).map(([key, { postgres }]) => [key, postgres])
  ),
  guidance:
    `These budgets allow more than ${POSTGRES_LIMIT} Postgres round trips, or more than the ceiling in ` +
    "backend/query-budget-debt.json. Cut the route's round trips (docs/conventions/QueryPerformance.md) " +
    'instead of raising the budget:',
  probe: () => {
    expect([...overLimit({ 'GET /a': fixture(3), 'PUT /b': fixture(4) })]).toEqual([['PUT /b', 4]]);
  },
});

test('every traced public route is a public route in ROUTE_PERMISSIONS', () => {
  const notPublic = TRACED_PUBLIC_KEYS.filter((key) => {
    const rule = ROUTE_PERMISSIONS[key];
    return !rule || !isPublicRule(rule);
  });
  expect(notPublic).toEqual([]);
});

test('every route over the limit names the issue that plans its fix', () => {
  const missing = Object.entries(debt.overBudget)
    .filter(([, { issue }]) => !/^#\d+$/.test(issue))
    .map(([key]) => key);
  expect(missing).toEqual([]);
});
