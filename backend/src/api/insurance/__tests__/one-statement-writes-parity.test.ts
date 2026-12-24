import { describe, expect, test } from 'bun:test';
import { ON_POSTGRES, SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import {
  ARCHIVED_CAR,
  attachPhoto,
  CARS,
  createPolicy,
  editedTermStamps,
  fileClaim,
  type Harness,
  NOW,
  normalized,
  type Outcome,
  outcomeOf,
  type Send,
  STRANGER_CAR,
  type Step,
  stampsOutOfOrder,
  ZONE,
} from './parity-harness';

const [A, B, C] = CARS as [string, string, string];

interface Scenario {
  name: string;
  setup?: Step;
  send: Send;
  status: number;
  editsTerm?: number;
  route?: string;
}

const FILE_CLAIM = 'POST /api/v1/insurance/:id/claims';
const EDIT_CLAIM = 'PUT /api/v1/insurance/:id/claims/:claimId';
const DELETE_CLAIM = 'DELETE /api/v1/insurance/:id/claims/:claimId';

const budgets: { routes: Record<string, { sqlite: number; postgres: number }> } = await Bun.file(
  `${import.meta.dir}/../../../../query-budgets.json`
).json();

function budgetOf(route: string): number {
  const budget = budgets.routes[route]?.[ON_POSTGRES ? 'postgres' : 'sqlite'];
  expect(budget, route).toBeDefined();
  return budget as number;
}

const term = (start: string, end: string, extra: Record<string, unknown> = {}) => ({
  startDate: `${start}T00:00:00.000Z`,
  endDate: `${end}T00:00:00.000Z`,
  vehicleCoverage: { vehicleIds: [A] },
  ...extra,
});

const twoTermPolicy = {
  company: 'Acme Mutual',
  timeZone: ZONE,
  terms: [
    term('2023-01-01', '2024-01-01', {
      totalCost: 900,
      deductibleAmount: 500,
      policyNumber: 'OLD-1',
      agentName: 'Pat',
      premiumFrequency: 'monthly',
      vehicleCoverage: { vehicleIds: [A, B] },
    }),
    term('2024-01-01', '2025-01-01', {
      totalCost: 1000,
      coverageLimit: 100_000,
      policyNumber: 'NEW-2',
      premiumFrequency: 'semi-annual',
      coverageDescription: 'Full cover',
      vehicleCoverage: { vehicleIds: [A, B] },
    }),
  ],
};

const withTwoTerms: Step = async (h) => {
  await createPolicy(h, twoTermPolicy);
  const [first] = h.termIds as [string];
  await h.ctx.sql.run(
    "INSERT INTO insurance_term_discounts (id, term_id, label, amount) VALUES ('disc-z', ?, 'Safe driver', 5000), ('disc-a', ?, 'Multi car', 2500)",
    [first, first]
  );
};

const withReceipt: Step = async (h) => {
  await withTwoTerms(h);
  const [expense] = await h.premiumIds(h.termIds[1] as string);
  await attachPhoto(h, 'expense', expense as string);
};

const withClaims: Step = async (h) => {
  await withTwoTerms(h);
  await fileClaim(h, { claimDate: '2024-03-01', claimType: 'collision', payoutAmount: 250 });
  await fileClaim(h, {
    claimDate: '2024-05-01',
    claimType: 'weather',
    vehicleId: A,
    termId: h.termIds[1],
  });
  await attachPhoto(h, 'insurance_claim', h.claimIds[0] as string);
};

const policyPath = (h: Harness) => `/api/v1/insurance/${h.policyId}`;
const termPath = (h: Harness, i: number) => `${policyPath(h)}/terms/${h.termIds[i]}`;
const claimsPath = (h: Harness) => `${policyPath(h)}/claims`;
const claimPath = (h: Harness, i: number) => `${claimsPath(h)}/${h.claimIds[i]}`;

const CREATE: Scenario[] = [
  {
    name: 'a policy with an uncosted term',
    send: (h) =>
      h.request('POST', '/api/v1/insurance', {
        company: 'Sweep Mutual',
        terms: [term('2024-06-01', '2025-06-01')],
      }),
    status: 201,
  },
  {
    name: 'a policy with two costed terms, old coverages and lifted fields',
    send: (h) => h.request('POST', '/api/v1/insurance', twoTermPolicy),
    status: 201,
  },
  {
    name: 'a policy with monthly, percentage and fixed-amount premiums',
    send: (h) =>
      h.request('POST', '/api/v1/insurance', {
        company: 'Split Mutual',
        notes: 'three terms',
        isActive: false,
        timeZone: ZONE,
        terms: [
          term('2022-01-15', '2023-01-15', {
            monthlyCost: 55.5,
            agentEmail: 'agent@example.com',
            vehicleCoverage: { vehicleIds: [A, B, C] },
          }),
          term('2023-01-15', '2024-01-15', {
            totalCost: 1000,
            vehicleCoverage: { vehicleIds: [B, A] },
            splitConfig: {
              method: 'percentage',
              allocations: [
                { vehicleId: B, percentage: 70 },
                { vehicleId: A, percentage: 30 },
              ],
            },
          }),
          term('2024-01-15', '2024-07-15', {
            totalCost: 600,
            premiumFrequency: 'Semi-Annual',
            vehicleCoverage: { vehicleIds: [C, A] },
            splitConfig: {
              method: 'absolute',
              allocations: [
                { vehicleId: C, amount: 400 },
                { vehicleId: A, amount: 200 },
              ],
            },
          }),
        ],
      }),
    status: 201,
  },
  {
    name: 'overlapping terms on one car',
    send: (h) =>
      h.request('POST', '/api/v1/insurance', {
        company: 'Overlap Mutual',
        terms: [term('2024-01-01', '2025-01-01'), term('2024-06-01', '2025-06-01')],
      }),
    status: 400,
  },
  {
    name: 'an archived car',
    send: (h) =>
      h.request('POST', '/api/v1/insurance', {
        company: 'Archive Mutual',
        terms: [
          term('2024-01-01', '2025-01-01', { vehicleCoverage: { vehicleIds: [ARCHIVED_CAR] } }),
        ],
      }),
    status: 400,
  },
  {
    name: "someone else's car",
    send: (h) =>
      h.request('POST', '/api/v1/insurance', {
        company: 'Stranger Mutual',
        terms: [
          term('2024-01-01', '2025-01-01', { vehicleCoverage: { vehicleIds: [STRANGER_CAR] } }),
        ],
      }),
    status: 404,
  },
  {
    name: 'a term longer than the limit',
    send: (h) =>
      h.request('POST', '/api/v1/insurance', {
        company: 'Long Mutual',
        terms: [term('2020-01-01', '2025-01-01')],
      }),
    status: 400,
  },
];

const ADD_TERM: Scenario[] = [
  {
    name: 'a renewal whose policy number becomes the newest',
    setup: withTwoTerms,
    send: (h) =>
      h.request(
        'POST',
        `${policyPath(h)}/terms`,
        term('2025-01-01', '2026-01-01', {
          totalCost: 1100,
          policyNumber: 'RENEW-3',
          agentPhone: '555-0100',
          timeZone: ZONE,
          vehicleCoverage: { vehicleIds: [A, C] },
        })
      ),
    status: 201,
  },
  {
    name: 'a renewal with a fixed-amount split and a deductible',
    setup: withTwoTerms,
    send: (h) =>
      h.request(
        'POST',
        `${policyPath(h)}/terms`,
        term('2025-01-01', '2026-01-01', {
          totalCost: 800,
          deductibleAmount: 250,
          vehicleCoverage: { vehicleIds: [A, B] },
          splitConfig: {
            method: 'absolute',
            allocations: [
              { vehicleId: A, amount: 500 },
              { vehicleId: B, amount: 300 },
            ],
          },
        })
      ),
    status: 201,
  },
  {
    name: 'a renewal that overlaps a term',
    setup: withTwoTerms,
    send: (h) => h.request('POST', `${policyPath(h)}/terms`, term('2024-06-01', '2025-06-01')),
    status: 400,
  },
];

const UPDATE_TERM: Scenario[] = [
  {
    name: 'a new cost that replaces the premium and its receipt',
    setup: withReceipt,
    send: (h) => h.request('PUT', termPath(h, 1), { totalCost: 1500, timeZone: ZONE }),
    status: 200,
    editsTerm: 1,
  },
  {
    name: 'contact details only, keeping the premium',
    setup: withReceipt,
    send: (h) => h.request('PUT', termPath(h, 1), { agentPhone: '555-0199' }),
    status: 200,
    editsTerm: 1,
  },
  {
    name: 'a coverage change that removes, adds and reorders cars',
    setup: withReceipt,
    send: (h) => h.request('PUT', termPath(h, 1), { vehicleCoverage: { vehicleIds: [C, A] } }),
    status: 200,
    editsTerm: 1,
  },
  {
    name: 'old coverages cleared and set',
    setup: withTwoTerms,
    send: (h) =>
      h.request('PUT', termPath(h, 0), { deductibleAmount: null, coverageLimit: 75_000 }),
    status: 200,
    editsTerm: 0,
  },
  {
    name: 'a confirmed old coverage left alone',
    setup: async (h) => {
      await withTwoTerms(h);
      const res = await h.ctx.authed('POST', `${policyPath(h)}/coverages/confirm`);
      expect(res.status).toBe(200);
    },
    send: (h) => h.request('PUT', termPath(h, 0), { deductibleAmount: 900, policyNumber: null }),
    status: 200,
    editsTerm: 0,
  },
  {
    name: 'monthly pricing and new dates',
    setup: withTwoTerms,
    send: (h) =>
      h.request('PUT', termPath(h, 1), {
        totalCost: null,
        monthlyCost: 80,
        startDate: '2024-02-01T00:00:00.000Z',
        endDate: '2024-12-01T00:00:00.000Z',
        premiumFrequency: 'quarterly',
        timeZone: ZONE,
      }),
    status: 200,
    editsTerm: 1,
  },
  {
    name: 'a fixed split that no longer covers the cars',
    setup: async (h) => {
      await withTwoTerms(h);
      const res = await h.ctx.authed('PUT', termPath(h, 1), {
        splitConfig: {
          method: 'absolute',
          allocations: [
            { vehicleId: A, amount: 600 },
            { vehicleId: B, amount: 400 },
          ],
        },
      });
      expect(res.status).toBe(200);
    },
    send: (h) => h.request('PUT', termPath(h, 1), { vehicleCoverage: { vehicleIds: [A, C] } }),
    status: 400,
  },
  {
    name: 'dates that overlap the other term',
    setup: withTwoTerms,
    send: (h) => h.request('PUT', termPath(h, 1), { startDate: '2023-06-01T00:00:00.000Z' }),
    status: 400,
  },
  {
    name: 'an archived car added',
    setup: withTwoTerms,
    send: (h) =>
      h.request('PUT', termPath(h, 1), { vehicleCoverage: { vehicleIds: [A, ARCHIVED_CAR] } }),
    status: 400,
  },
];

const DELETE_TERM: Scenario[] = [
  {
    name: 'the newest term with its premium receipt',
    setup: withReceipt,
    send: (h) => h.request('DELETE', termPath(h, 1)),
    status: 200,
  },
  {
    name: 'a term that is not on the policy',
    setup: withTwoTerms,
    send: (h) => h.request('DELETE', `${policyPath(h)}/terms/missing-term`),
    status: 404,
  },
];

const POLICY: Scenario[] = [
  {
    name: 'a policy edit',
    setup: withTwoTerms,
    send: (h) =>
      h.request('PUT', policyPath(h), { company: 'Renamed', notes: null, isActive: false }),
    status: 200,
  },
  {
    name: 'a policy delete with claims, photos and premiums',
    setup: async (h) => {
      await withClaims(h);
      await attachPhoto(h, 'insurance_policy', h.policyId);
      const [expense] = await h.premiumIds(h.termIds[0] as string);
      await attachPhoto(h, 'expense', expense as string);
    },
    send: (h) => h.request('DELETE', policyPath(h)),
    status: 200,
  },
];

const CLAIMS: Scenario[] = [
  {
    name: 'a claim filed for a covered car on a term, with every field',
    setup: withTwoTerms,
    send: (h) =>
      h.request('POST', claimsPath(h), {
        claimDate: '2024-04-01',
        claimType: 'collision',
        description: 'Rear-ended',
        status: 'in_progress',
        payoutAmount: 1234.56,
        faultDesignation: 'not_at_fault',
        vehicleId: B,
        termId: h.termIds[0],
      }),
    route: FILE_CLAIM,
    status: 201,
  },
  {
    name: 'a claim filed with no car or term',
    setup: withTwoTerms,
    send: (h) => h.request('POST', claimsPath(h), { claimDate: '2024-04-01', claimType: 'theft' }),
    route: FILE_CLAIM,
    status: 201,
  },
  {
    name: 'a claim filed for a covered car without a term',
    setup: withTwoTerms,
    send: (h) =>
      h.request('POST', claimsPath(h), {
        claimDate: '2024-04-01',
        claimType: 'weather',
        payoutAmount: 80,
        vehicleId: A,
      }),
    route: FILE_CLAIM,
    status: 201,
  },
  {
    name: 'a claim filed for an uncovered car',
    setup: withTwoTerms,
    send: (h) =>
      h.request('POST', claimsPath(h), {
        claimDate: '2024-04-01',
        claimType: 'collision',
        vehicleId: C,
      }),
    status: 400,
  },
  {
    name: 'a claim filed on a term that is not on the policy',
    setup: withTwoTerms,
    send: (h) =>
      h.request('POST', claimsPath(h), {
        claimDate: '2024-04-01',
        claimType: 'collision',
        termId: 'missing-term',
      }),
    status: 400,
  },
  {
    name: 'a claim filed for an archived car',
    setup: withTwoTerms,
    send: (h) =>
      h.request('POST', claimsPath(h), {
        claimDate: '2024-04-01',
        claimType: 'collision',
        vehicleId: ARCHIVED_CAR,
      }),
    status: 400,
  },
  {
    name: 'a claim status and payout edit',
    setup: withClaims,
    route: EDIT_CLAIM,
    send: (h) => h.request('PUT', claimPath(h, 0), { status: 'settled', payoutAmount: 300 }),
    status: 200,
  },
  {
    name: 'a claim moved to a covered car and term',
    setup: withClaims,
    route: EDIT_CLAIM,
    send: (h) => h.request('PUT', claimPath(h, 0), { vehicleId: B, termId: h.termIds[0] }),
    status: 200,
  },
  {
    name: 'a claim moved to an uncovered car',
    setup: withClaims,
    route: EDIT_CLAIM,
    send: (h) => h.request('PUT', claimPath(h, 0), { vehicleId: C }),
    status: 400,
  },
  {
    name: 'a claim moved to an archived car',
    setup: withClaims,
    route: EDIT_CLAIM,
    send: (h) => h.request('PUT', claimPath(h, 1), { vehicleId: ARCHIVED_CAR }),
    status: 400,
  },
  {
    name: 'a claim moved to a term that is not on the policy',
    setup: withClaims,
    route: EDIT_CLAIM,
    send: (h) => h.request('PUT', claimPath(h, 1), { termId: 'missing-term' }),
    status: 400,
  },
  {
    name: 'a claim that is not on the policy',
    setup: withClaims,
    route: EDIT_CLAIM,
    send: (h) => h.request('PUT', `${policyPath(h)}/claims/missing-claim`, { status: 'settled' }),
    status: 404,
  },
  {
    name: 'a claim type change from collision to theft',
    setup: withClaims,
    route: EDIT_CLAIM,
    send: (h) => h.request('PUT', claimPath(h, 0), { claimType: 'theft', description: 'Stolen' }),
    status: 200,
  },
  {
    name: 'a claim delete with its photo',
    setup: withClaims,
    route: DELETE_CLAIM,
    send: (h) => h.request('DELETE', claimPath(h, 0)),
    status: 200,
  },
  {
    name: 'a delete of a claim that is not on the policy',
    setup: withClaims,
    route: DELETE_CLAIM,
    send: (h) => h.request('DELETE', `${policyPath(h)}/claims/missing-claim`),
    status: 404,
  },
];

const GROUPS: [string, Scenario[]][] = [
  ['creating a policy', CREATE],
  ['adding a term', ADD_TERM],
  ['editing a term', UPDATE_TERM],
  ['deleting a term', DELETE_TERM],
  ['editing and deleting a policy', POLICY],
  ['filing, editing and deleting a claim', CLAIMS],
];

const none: Step = async () => {};

function expectOneStampAfterLocks(outcome: Outcome, termIndex: number) {
  const termId = outcome.seeded.termIds[termIndex] as string;
  const stamps = editedTermStamps(outcome, termId);
  expect(new Set(Object.values(stamps)).size, JSON.stringify(stamps)).toBe(1);
  expect(stamps.storedTerm).toBeGreaterThanOrEqual(Math.floor(NOW.getTime() / 1000));
}

function expectSameOutcomes(fast: Outcome, slow: Outcome, dev: Outcome) {
  if (fast.devPolicy !== undefined) {
    expect((fast.body as { data: unknown }).data).toEqual(fast.devPolicy);
  }
  expect(normalized({ ...fast, roundTrips: 0 })).toBe(normalized({ ...slow, roundTrips: 0 }));
  expect(normalized({ ...fast, roundTrips: 0 })).toBe(normalized({ ...dev, roundTrips: 0 }));
}

const CLAIM_ROUTES = new Set([FILE_CLAIM, EDIT_CLAIM, DELETE_CLAIM]);

interface StampedClaim {
  createdAt?: unknown;
  updatedAt?: unknown;
}

function claimStamps(outcome: Outcome) {
  const data = (outcome.body as { data?: StampedClaim }).data;
  const rows = outcome.tables.claims as { created_at: unknown; updated_at: unknown }[];
  return {
    returned: [data?.createdAt, data?.updatedAt],
    stored: rows.map((row) => [row.created_at, row.updated_at]),
  };
}

function expectSameClaimStamps(scenario: Scenario, fast: Outcome, slow: Outcome, dev: Outcome) {
  if (!scenario.route || !CLAIM_ROUTES.has(scenario.route)) return;
  expect(claimStamps(fast)).toEqual(claimStamps(dev));
  expect(claimStamps(slow)).toEqual(claimStamps(dev));
  if (scenario.status < 300 && scenario.route !== DELETE_CLAIM) {
    expect(claimStamps(dev).returned.every((at) => typeof at === 'string')).toBe(true);
  }
}

function expectStampsInOrder(scenario: Scenario, outcomes: Outcome[]) {
  for (const outcome of outcomes) {
    expect(stampsOutOfOrder(outcome)).toBe(0);
    if (scenario.editsTerm !== undefined) {
      expectOneStampAfterLocks(outcome, scenario.editsTerm);
    }
  }
}

function expectWithinBudget(scenario: Scenario, fast: Outcome, slow: Outcome) {
  if (scenario.status >= 400) {
    return;
  }
  if (ON_POSTGRES) {
    expect(fast.roundTrips).toBeLessThanOrEqual(3);
    expect(slow.roundTrips).toBeGreaterThan(3);
  }
  if (scenario.route) {
    expect(fast.roundTrips).toBeLessThanOrEqual(budgetOf(scenario.route));
  }
}

for (const [group, scenarios] of GROUPS) {
  describe(`${group} in one statement matches the transaction path`, () => {
    for (const scenario of scenarios) {
      test(
        scenario.name,
        async () => {
          const setup = scenario.setup ?? none;
          const fast = await outcomeOf(setup, scenario.send, true);
          const slow = await outcomeOf(setup, scenario.send, false);
          const dev = await outcomeOf(setup, scenario.send, 'dev');
          expect(fast.status, JSON.stringify(fast.body)).toBe(scenario.status);
          expectSameOutcomes(fast, slow, dev);
          expectSameClaimStamps(scenario, fast, slow, dev);
          expectStampsInOrder(scenario, [fast, slow, dev]);
          expectWithinBudget(scenario, fast, slow);
        },
        SETUP_TIMEOUT_MS
      );
    }
  });
}
