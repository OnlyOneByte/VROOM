import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { activityChecksSettled } from '../../../middleware/activity';
import { ON_POSTGRES, SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { insuranceOneStatement } from '../one-statement';
import { CARS, createPolicy, fileClaim, type Harness, newHarness, ZONE } from './parity-harness';

const [A, B] = CARS as [string, string];
const INSURANCE_ROWS =
  /"(insurance_policies|insurance_terms|insurance_term_vehicles|insurance_claims|expenses)"/;
const PREFERENCES = 'from "user_preferences"';
const LOCKED = /for (key share|share|no key update|update)\b/i;

let h: Harness | undefined;

afterEach(() => {
  h?.ctx.close();
  h = undefined;
});

const term = (start: string, end: string, totalCost: number) => ({
  startDate: `${start}T00:00:00.000Z`,
  endDate: `${end}T00:00:00.000Z`,
  totalCost,
  vehicleCoverage: { vehicleIds: [A] },
});

async function seeded(): Promise<Harness> {
  const harness = await newHarness();
  await createPolicy(harness, {
    company: 'Lock Order Mutual',
    timeZone: ZONE,
    terms: [
      term('2024-01-01', '2025-01-01', 1000),
      { ...term('2025-01-01', '2026-01-01', 1100), vehicleCoverage: { vehicleIds: [A, B] } },
    ],
  });
  await fileClaim(harness, {
    claimDate: '2024-03-01',
    claimType: 'collision',
    payoutAmount: 400,
    termId: harness.termIds[0],
    vehicleId: A,
  });
  return harness;
}

type Send = (harness: Harness) => Promise<Response>;

const claimPath = (harness: Harness) =>
  `/api/v1/insurance/${harness.policyId}/claims/${harness.claimIds[0]}`;

const POLICY_WRITES: [string, Send][] = [
  [
    'a renewal',
    (harness) =>
      harness.request(
        'POST',
        `/api/v1/insurance/${harness.policyId}/terms`,
        term('2026-01-01', '2027-01-01', 1200)
      ),
  ],
  [
    'a term edit',
    (harness) =>
      harness.request('PUT', `/api/v1/insurance/${harness.policyId}/terms/${harness.termIds[0]}`, {
        totalCost: 1500,
        vehicleCoverage: { vehicleIds: [A, B] },
      }),
  ],
  [
    'a term delete',
    (harness) =>
      harness.request(
        'DELETE',
        `/api/v1/insurance/${harness.policyId}/terms/${harness.termIds[0]}`
      ),
  ],
  [
    'a policy edit',
    (harness) =>
      harness.request('PUT', `/api/v1/insurance/${harness.policyId}`, {
        company: 'Renamed Mutual',
      }),
  ],
  [
    'a policy delete',
    (harness) => harness.request('DELETE', `/api/v1/insurance/${harness.policyId}`),
  ],
  ['a claim edit', (harness) => harness.request('PUT', claimPath(harness), { payoutAmount: 650 })],
  [
    'a claim moved to another term',
    (harness) => harness.request('PUT', claimPath(harness), { termId: harness.termIds[1] }),
  ],
  [
    'a claim moved to another car',
    (harness) =>
      harness.request('PUT', claimPath(harness), { termId: harness.termIds[1], vehicleId: B }),
  ],
  ['a claim delete', (harness) => harness.request('DELETE', claimPath(harness))],
];

const PRICED_WRITES: [string, Send][] = [
  [
    'a policy create',
    (harness) =>
      harness.request('POST', '/api/v1/insurance', {
        company: 'Second Mutual',
        terms: [term('2024-01-01', '2025-01-01', 800)],
      }),
  ],
];

function inTransaction(sql: readonly string[]): string[] {
  const begin = sql.findIndex((text) => /^BEGIN\b/i.test(text));
  expect(begin).toBeGreaterThanOrEqual(0);
  return sql.slice(begin + 1);
}

function expectPreferencesLockedFirst(statements: readonly string[]) {
  const first = statements.find((text) => text.includes(PREFERENCES) || INSURANCE_ROWS.test(text));
  expect(first).toBeDefined();
  const text = first as string;
  expect(text).toContain(PREFERENCES);
  const preferences = text.indexOf(PREFERENCES);
  expect(LOCKED.test(text.slice(preferences))).toBe(true);
  const touched = text.search(INSURANCE_ROWS);
  if (touched > -1) expect(preferences).toBeLessThan(touched);
}

function expectPolicyLockOrder(statements: readonly string[]) {
  const lock = statements.find((text) => text.includes('from "insurance_policies"')) ?? '';
  expect(lock).toStartWith('with "locked_0"');
  const preferences = lock.indexOf(PREFERENCES);
  const policy = lock.indexOf('from "insurance_policies"');
  const terms = lock.indexOf('from "insurance_terms"');
  const cars = lock.indexOf('from "vehicles"');
  expect(preferences).toBeGreaterThan(-1);
  expect(policy).toBeGreaterThan(preferences);
  expect(terms).toBeGreaterThan(policy);
  if (cars > -1) {
    expect(cars).toBeGreaterThan(preferences);
    expect(cars).toBeLessThan(policy);
  }
}

async function traced(fast: boolean, send: Send) {
  h = await seeded();
  const harness = h;
  const forced = fast ? null : spyOn(insuranceOneStatement, 'applies').mockReturnValue(false);
  try {
    const trace = await traceRequest(() => send(harness), false);
    expect(trace.status).toBeLessThan(300);
    return inTransaction(trace.sql);
  } finally {
    forced?.mockRestore();
  }
}

describe.skipIf(!ON_POSTGRES)('insurance writes take their locks in one global order', () => {
  for (const fast of [true, false]) {
    const path = fast ? 'one statement' : 'transaction path';
    for (const [name, send] of POLICY_WRITES) {
      test(
        `${name} locks the owner's currency, the cars, the policy and then its terms before it reads any of them (${path})`,
        async () => {
          const statements = await traced(fast, send);
          expectPreferencesLockedFirst(statements);
          expectPolicyLockOrder(statements);
        },
        SETUP_TIMEOUT_MS
      );
    }
    for (const [name, send] of PRICED_WRITES) {
      test(
        `${name} locks the owner's currency before any insurance row (${path})`,
        async () => {
          expectPreferencesLockedFirst(await traced(fast, send));
        },
        SETUP_TIMEOUT_MS
      );
    }
  }
});

const FIRST_PRICED_WRITES: [string, Send][] = [
  ...PRICED_WRITES,
  [
    'a renewal',
    (harness) =>
      harness.request(
        'POST',
        `/api/v1/insurance/${harness.policyId}/terms`,
        term('2026-01-01', '2027-01-01', 1200)
      ),
  ],
  [
    'a term edit',
    (harness) =>
      harness.request('PUT', `/api/v1/insurance/${harness.policyId}/terms/${harness.termIds[0]}`, {
        totalCost: 1500,
      }),
  ],
  [
    'a claim filing',
    (harness) =>
      harness.request('POST', `/api/v1/insurance/${harness.policyId}/claims`, {
        claimDate: '2024-04-01',
        claimType: 'theft',
        payoutAmount: 300,
      }),
  ],
  ['a claim edit', (harness) => harness.request('PUT', claimPath(harness), { payoutAmount: 650 })],
];

async function preferenceRows(harness: Harness) {
  return (await harness.ctx.sql.all(
    'SELECT currency_unit FROM user_preferences WHERE user_id = ?',
    [harness.ctx.user.id]
  )) as { currency_unit: string }[];
}

describe.skipIf(!ON_POSTGRES)(
  'a priced insurance write by an account with no preferences row',
  () => {
    for (const fast of [true, false]) {
      const path = fast ? 'one statement' : 'transaction path';
      for (const [name, send] of FIRST_PRICED_WRITES) {
        test(
          `${name} creates the default preferences row before it locks it (${path})`,
          async () => {
            h = await seeded();
            const harness = h;
            await activityChecksSettled();
            await harness.ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [
              harness.ctx.user.id,
            ]);
            const forced = fast
              ? null
              : spyOn(insuranceOneStatement, 'applies').mockReturnValue(false);
            try {
              const trace = await traceRequest(() => send(harness), false);
              expect(trace.status).toBeLessThan(300);
              const begin = trace.sql.findIndex((text) => /^BEGIN\b/i.test(text));
              const created = trace.sql.findIndex((text) =>
                /^insert into "user_preferences"/i.test(text)
              );
              expect(created).toBeGreaterThan(-1);
              if (begin > -1) expect(created).toBeLessThan(begin);
              expect(await preferenceRows(harness)).toEqual([{ currency_unit: 'USD' }]);
            } finally {
              forced?.mockRestore();
            }
          },
          SETUP_TIMEOUT_MS
        );
      }
    }
  }
);
