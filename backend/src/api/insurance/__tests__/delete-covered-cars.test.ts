import { afterEach, describe, expect, type Mock, setSystemTime, spyOn, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { repos } from '../../../app-context';
import * as rowLocks from '../../../db/row-locks';
import { ConflictError } from '../../../errors';
import { ON_POSTGRES, SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import { applyPlan } from '../fast-writes';
import { insuranceOneStatement } from '../one-statement';
import { refuseChangedCars } from '../policy-locks';
import { readPolicies } from '../policy-reads';
import { planDeleteTerm } from '../write-plan';
import {
  attachPhoto,
  CARS,
  createPolicy,
  type Harness,
  NOW,
  newHarness,
  OWNER,
} from './parity-harness';

const [A, B, C] = CARS as [string, string, string];
const CARS_CHANGED =
  'The cars on this policy changed while this was being saved. Reload and try again';

let h: Harness | undefined;
const spies: Mock<(...args: never[]) => unknown>[] = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  h?.ctx.close();
  h = undefined;
  setSystemTime();
});

const term = (start: string, end: string, cars: string[]) => ({
  startDate: `${start}T00:00:00.000Z`,
  endDate: `${end}T00:00:00.000Z`,
  totalCost: 1000,
  vehicleCoverage: { vehicleIds: cars },
});

async function seeded(first: string[], second: string[]): Promise<Harness> {
  const harness = await newHarness();
  await createPolicy(harness, {
    company: 'Covered Cars Mutual',
    terms: [term('2024-01-01', '2025-01-01', first), term('2025-01-01', '2026-01-01', second)],
  });
  h = harness;
  return harness;
}

async function snapshotOf(harness: Harness) {
  const { policies, items } = await readPolicies({ policyId: harness.policyId });
  const policy = policies[0];
  if (!policy) throw new Error('the seeded policy is missing');
  return { policy, items };
}

const missShare = (harness: Harness, termId: string, car: string) =>
  harness.ctx.sql.run(
    'UPDATE insurance_term_vehicles SET premium_amount = 1 WHERE term_id = ? AND vehicle_id = ?',
    [termId, car]
  );

const coverCar = (harness: Harness, termId: string, car: string) =>
  harness.ctx.sql.run('INSERT INTO insurance_term_vehicles (term_id, vehicle_id) VALUES (?, ?)', [
    termId,
    car,
  ]);

function capturedLocks(): rowLocks.LockTarget[][] {
  const captured: rowLocks.LockTarget[][] = [];
  const write = rowLocks.writeUnderLocks;
  const spy = spyOn(rowLocks, 'writeUnderLocks').mockImplementation((async (
    db: never,
    targets: rowLocks.LockTarget[],
    statement: never
  ) => {
    captured.push(targets);
    return ON_POSTGRES ? write(db, targets, statement) : [];
  }) as never);
  spies.push(spy as never);
  return captured;
}

function policyLocks(captured: rowLocks.LockTarget[][]) {
  const dialect = new PgDialect();
  const locks = captured.find((targets) =>
    targets.some((t) => dialect.sqlToQuery(t.rows).sql.includes('"insurance_policies"'))
  );
  expect(locks).toBeDefined();
  return (locks ?? []).map(({ strength, rows }) => {
    const { sql, params } = dialect.sqlToQuery(rows);
    const table = /from "(\w+)"/.exec(sql)?.[1];
    return table === 'vehicles' ? `${strength} vehicles ${params[0]}` : `${strength} ${table}`;
  });
}

describe('a term delete plan', () => {
  test(
    "covers the term's cars and the cars of the surviving shares it rewrites, none of them active",
    async () => {
      const harness = await seeded([B], [A]);
      const [deleted, surviving] = harness.termIds as [string, string];
      await missShare(harness, surviving, A);
      const plan = planDeleteTerm((await snapshotOf(harness)).policy, deleted, NOW);
      expect(plan?.activeCars).toEqual([]);
      expect(plan?.coverWithin).toEqual({ termId: deleted, cars: [B, A] });
    },
    SETUP_TIMEOUT_MS
  );

  test(
    "covers only the term's cars when no surviving share changes",
    async () => {
      const harness = await seeded([B], [A]);
      const plan = planDeleteTerm(
        (await snapshotOf(harness)).policy,
        harness.termIds[0] ?? '',
        NOW
      );
      expect(plan?.coverWithin?.cars).toEqual([B]);
    },
    SETUP_TIMEOUT_MS
  );
});

describe('the fast insurance deletes', () => {
  test(
    'a term delete share-locks its covered cars by id between the preferences and the policy',
    async () => {
      const harness = await seeded([B], [A]);
      const [deleted, surviving] = harness.termIds as [string, string];
      await missShare(harness, surviving, A);
      const { policy, items } = await snapshotOf(harness);
      const plan = planDeleteTerm(policy, deleted, NOW);
      if (!plan) throw new Error('the term delete did not plan');
      const captured = capturedLocks();
      await applyPlan(plan, { userId: OWNER, policyId: policy.id }, items);
      expect(policyLocks(captured)).toEqual([
        'key share user_preferences',
        `share vehicles ${A}`,
        `share vehicles ${B}`,
        'update insurance_policies',
        'update insurance_terms',
      ]);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'a policy delete share-locks every car of every term by id between the preferences and the policy',
    async () => {
      const harness = await seeded([B], [A, B]);
      spies.push(spyOn(insuranceOneStatement, 'applies').mockReturnValue(true) as never);
      const captured = capturedLocks();
      const res = await harness.request('DELETE', `/api/v1/insurance/${harness.policyId}`);
      expect(res.status).toBe(200);
      expect(policyLocks(captured)).toEqual([
        'key share user_preferences',
        `share vehicles ${A}`,
        `share vehicles ${B}`,
        'update insurance_policies',
        'update insurance_terms',
      ]);
    },
    SETUP_TIMEOUT_MS
  );
});

describe('the locked-cars check of the transaction path', () => {
  test('passes when the cars read while locked are the locked cars, in any order', () => {
    expect(() => refuseChangedCars([B, A], [A, B])).not.toThrow();
  });

  test('refuses with the existing conflict when a car joined', () => {
    expect(() => refuseChangedCars([A, B], [A])).toThrow(new ConflictError(CARS_CHANGED));
  });

  test('refuses with the existing conflict when a car left', () => {
    expect(() => refuseChangedCars([A], [A, B])).toThrow(new ConflictError(CARS_CHANGED));
  });
});

async function withReceipt(harness: Harness, termId: string): Promise<void> {
  const [premium] = await harness.premiumIds(termId);
  if (!premium) throw new Error('the seeded term has no premium');
  await attachPhoto(harness, 'expense', premium);
}

async function deleteTargets(harness: Harness) {
  const rows = (query: string) => harness.ctx.sql.all(query, [harness.policyId]);
  return {
    terms: await rows('SELECT id FROM insurance_terms WHERE policy_id = ? ORDER BY id'),
    cars: await rows(
      'SELECT term_id, vehicle_id FROM insurance_term_vehicles WHERE term_id IN (SELECT id FROM insurance_terms WHERE policy_id = ?) ORDER BY term_id, vehicle_id'
    ),
    premiums: await rows(
      "SELECT id FROM expenses WHERE source_type = 'insurance_term' AND source_id IN (SELECT id FROM insurance_terms WHERE policy_id = ?) ORDER BY id"
    ),
    receipts: await rows(
      "SELECT id FROM photos WHERE entity_type = 'expense' AND entity_id IN (SELECT id FROM expenses WHERE source_type = 'insurance_term' AND source_id IN (SELECT id FROM insurance_terms WHERE policy_id = ?)) ORDER BY id"
    ),
  };
}

describe.skipIf(!ON_POSTGRES)('a fast insurance delete whose cars grew after the check', () => {
  test(
    'a policy delete deletes nothing, not even a premium or its receipt, and returns null',
    async () => {
      const harness = await seeded([A], [A, B]);
      for (const termId of harness.termIds) await withReceipt(harness, termId);
      const before = await deleteTargets(harness);
      expect(before.premiums).toHaveLength(3);
      expect(before.receipts).toHaveLength(2);
      const removed = await repos().insurancePolicies.deleteWithChildren(harness.policyId, OWNER, [
        A,
      ]);
      expect(removed).toBeNull();
      const kept = await harness.ctx.sql.all('SELECT id FROM insurance_policies WHERE id = ?', [
        harness.policyId,
      ]);
      expect(kept).toHaveLength(1);
      expect(await deleteTargets(harness)).toEqual(before);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'a term delete deletes nothing, not even a premium or its receipt, and returns null',
    async () => {
      const harness = await seeded([A], [A]);
      const deleted = harness.termIds[0] ?? '';
      await withReceipt(harness, deleted);
      const { policy, items } = await snapshotOf(harness);
      const plan = planDeleteTerm(policy, deleted, NOW);
      if (!plan) throw new Error('the term delete did not plan');
      await coverCar(harness, deleted, C);
      const before = await deleteTargets(harness);
      expect(before.premiums).toHaveLength(2);
      expect(before.receipts).toHaveLength(1);
      expect(await applyPlan(plan, { userId: OWNER, policyId: policy.id }, items)).toBeNull();
      const after = await deleteTargets(harness);
      expect(after).toEqual(before);
      expect(after.cars).toContainEqual({ term_id: deleted, vehicle_id: C });
    },
    SETUP_TIMEOUT_MS
  );
});

describe.skipIf(!ON_POSTGRES)('the transaction path of an insurance delete', () => {
  const paths = [
    ['a policy delete', (harness: Harness) => `/api/v1/insurance/${harness.policyId}`],
    [
      'a term delete',
      (harness: Harness) => `/api/v1/insurance/${harness.policyId}/terms/${harness.termIds[0]}`,
    ],
  ] as const;

  function readBeforeTheLockSees(cars: string[]): void {
    const policies = repos().insurancePolicies;
    const findById = policies.findById.bind(policies);
    spies.push(spyOn(insuranceOneStatement, 'applies').mockReturnValue(false) as never);
    spies.push(
      spyOn(policies, 'findById').mockImplementationOnce(async (id) => {
        const policy = await findById(id);
        return policy && { ...policy, vehicleIds: cars };
      }) as never
    );
  }

  async function expectRefused(harness: Harness, path: string): Promise<void> {
    const before = await deleteTargets(harness);
    const res = await harness.request('DELETE', path);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe(CARS_CHANGED);
    expect(await deleteTargets(harness)).toEqual(before);
  }

  for (const [name, path] of paths) {
    test(
      `${name} refuses when a car joined between the read and the lock`,
      async () => {
        const harness = await seeded([A], [A, B]);
        readBeforeTheLockSees([A]);
        await expectRefused(harness, path(harness));
      },
      SETUP_TIMEOUT_MS
    );

    test(
      `${name} refuses when a car left between the read and the lock`,
      async () => {
        const harness = await seeded([A], [A, B]);
        readBeforeTheLockSees([A, B, C]);
        await expectRefused(harness, path(harness));
      },
      SETUP_TIMEOUT_MS
    );

    test(
      `${name} still deletes when the cars read while locked are the cars it locked`,
      async () => {
        const harness = await seeded([A], [A, B]);
        spies.push(spyOn(insuranceOneStatement, 'applies').mockReturnValue(false) as never);
        const res = await harness.request('DELETE', path(harness));
        expect(res.status).toBe(200);
      },
      SETUP_TIMEOUT_MS
    );
  }
});
