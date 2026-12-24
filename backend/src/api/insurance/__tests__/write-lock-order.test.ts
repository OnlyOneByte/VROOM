import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { ON_POSTGRES, SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { insuranceOneStatement } from '../one-statement';
import { CARS, createPolicy, type Harness, newHarness, ZONE } from './parity-harness';

const [A, B] = CARS as [string, string];
const INSURANCE_ROWS = /"(insurance_policies|insurance_terms|insurance_term_vehicles|expenses)"/;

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
    terms: [term('2024-01-01', '2025-01-01', 1000)],
  });
  return harness;
}

const WRITES: [string, (harness: Harness) => Promise<Response>][] = [
  [
    'a renewal',
    (harness) =>
      harness.request(
        'POST',
        `/api/v1/insurance/${harness.policyId}/terms`,
        term('2025-01-01', '2026-01-01', 1200)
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
    'a policy delete',
    (harness) => harness.request('DELETE', `/api/v1/insurance/${harness.policyId}`),
  ],
];

function firstInsuranceStatementInTransaction(sql: readonly string[]): string {
  const begin = sql.findIndex((text) => /^BEGIN\b/i.test(text));
  expect(begin).toBeGreaterThanOrEqual(0);
  return sql.slice(begin + 1).find((text) => INSURANCE_ROWS.test(text)) ?? '';
}

describe.skipIf(!ON_POSTGRES)('insurance writes lock the policy before its terms', () => {
  for (const fast of [true, false]) {
    for (const [name, send] of WRITES) {
      test(
        `${name} locks the cars, the policy and then its terms before it reads either (${fast ? 'one statement' : 'transaction path'})`,
        async () => {
          h = await seeded();
          const harness = h;
          const forced = fast
            ? null
            : spyOn(insuranceOneStatement, 'applies').mockReturnValue(false);
          try {
            const trace = await traceRequest(() => send(harness), false);
            expect(trace.status).toBeLessThan(300);
            const first = firstInsuranceStatementInTransaction(trace.sql);
            expect(first).toStartWith('with "locked_0"');
            const policy = first.indexOf('from "insurance_policies"');
            const terms = first.indexOf('from "insurance_terms"');
            expect(policy).toBeGreaterThan(-1);
            expect(terms).toBeGreaterThan(policy);
            const cars = first.indexOf('from "vehicles"');
            if (cars > -1) expect(cars).toBeLessThan(policy);
          } finally {
            forced?.mockRestore();
          }
        },
        SETUP_TIMEOUT_MS
      );
    }
  }
});
