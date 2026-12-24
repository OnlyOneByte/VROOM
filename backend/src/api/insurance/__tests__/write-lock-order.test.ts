import { afterEach, describe, expect, type Mock, setSystemTime, spyOn, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { repos } from '../../../app-context';
import type { LockTarget } from '../../../db/row-locks';
import { activityChecksSettled } from '../../../middleware/activity';
import { ON_POSTGRES, SETUP_TIMEOUT_MS } from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { insuranceOneStatement } from '../one-statement';
import * as writeStatement from '../write-statement';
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
  setSystemTime();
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

type Write = { name: string; route: string; send: Send };

const POLICY_WRITES: Write[] = [
  {
    name: 'a renewal',
    route: 'POST /api/v1/insurance/:id/terms',
    send: (harness) =>
      harness.request(
        'POST',
        `/api/v1/insurance/${harness.policyId}/terms`,
        term('2026-01-01', '2027-01-01', 1200)
      ),
  },
  {
    name: 'a term edit',
    route: 'PUT /api/v1/insurance/:id/terms/:termId',
    send: (harness) =>
      harness.request('PUT', `/api/v1/insurance/${harness.policyId}/terms/${harness.termIds[0]}`, {
        totalCost: 1500,
        vehicleCoverage: { vehicleIds: [A, B] },
      }),
  },
  {
    name: 'a term delete',
    route: 'DELETE /api/v1/insurance/:id/terms/:termId',
    send: (harness) =>
      harness.request(
        'DELETE',
        `/api/v1/insurance/${harness.policyId}/terms/${harness.termIds[0]}`
      ),
  },
  {
    name: 'a policy edit',
    route: 'PUT /api/v1/insurance/:id',
    send: (harness) =>
      harness.request('PUT', `/api/v1/insurance/${harness.policyId}`, {
        company: 'Renamed Mutual',
      }),
  },
  {
    name: 'a policy delete',
    route: 'DELETE /api/v1/insurance/:id',
    send: (harness) => harness.request('DELETE', `/api/v1/insurance/${harness.policyId}`),
  },
  {
    name: 'a claim filing',
    route: 'POST /api/v1/insurance/:id/claims',
    send: (harness) =>
      harness.request('POST', `/api/v1/insurance/${harness.policyId}/claims`, {
        claimDate: '2024-04-01',
        claimType: 'theft',
        payoutAmount: 300,
        termId: harness.termIds[0],
        vehicleId: A,
      }),
  },
  {
    name: 'a claim filing with no car',
    route: 'POST /api/v1/insurance/:id/claims',
    send: (harness) =>
      harness.request('POST', `/api/v1/insurance/${harness.policyId}/claims`, {
        claimDate: '2024-04-01',
        claimType: 'theft',
        payoutAmount: 300,
      }),
  },
  {
    name: 'a claim edit',
    route: 'PUT /api/v1/insurance/:id/claims/:claimId',
    send: (harness) => harness.request('PUT', claimPath(harness), { payoutAmount: 650 }),
  },
  {
    name: 'a claim moved to another term',
    route: 'PUT /api/v1/insurance/:id/claims/:claimId',
    send: (harness) => harness.request('PUT', claimPath(harness), { termId: harness.termIds[1] }),
  },
  {
    name: 'a claim moved to another car',
    route: 'PUT /api/v1/insurance/:id/claims/:claimId',
    send: (harness) =>
      harness.request('PUT', claimPath(harness), { termId: harness.termIds[1], vehicleId: B }),
  },
  {
    name: 'a claim delete',
    route: 'DELETE /api/v1/insurance/:id/claims/:claimId',
    send: (harness) => harness.request('DELETE', claimPath(harness)),
  },
];

const POLICY_CREATE: Write = {
  name: 'a policy create',
  route: 'POST /api/v1/insurance',
  send: (harness) =>
    harness.request('POST', '/api/v1/insurance', {
      company: 'Second Mutual',
      terms: [term('2024-01-01', '2025-01-01', 800)],
    }),
};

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
    expect(lock.slice(cars, policy)).toContain('"vehicles"."user_id" = ');
  }
}

function forcedPath(fast: boolean): Mock<(...args: never[]) => unknown>[] {
  if (fast) return [];
  return [
    spyOn(insuranceOneStatement, 'applies').mockReturnValue(false),
    spyOn(repos().insuranceClaims, 'createIfCurrency').mockResolvedValue(null),
  ] as Mock<(...args: never[]) => unknown>[];
}

async function traceOn(harness: Harness, fast: boolean, send: Send) {
  const forced = forcedPath(fast);
  try {
    const trace = await traceRequest(() => send(harness), false);
    expect(trace.status).toBeLessThan(300);
    return trace;
  } finally {
    for (const spy of forced) spy.mockRestore();
  }
}

async function traced(fast: boolean, send: Send) {
  h = await seeded();
  return inTransaction((await traceOn(h, fast, send)).sql);
}

describe.skipIf(!ON_POSTGRES)('insurance writes take their locks in one global order', () => {
  for (const fast of [true, false]) {
    const path = fast ? 'one statement' : 'transaction path';
    for (const { name, send } of POLICY_WRITES) {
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
    test(
      `${POLICY_CREATE.name} locks the owner's currency before any insurance row (${path})`,
      async () => {
        expectPreferencesLockedFirst(await traced(fast, POLICY_CREATE.send));
      },
      SETUP_TIMEOUT_MS
    );
  }
});

const TERM_DELETE = POLICY_WRITES.find((write) => write.name === 'a term delete') as Write;

function termLockOf(statements: readonly string[]): string {
  const lock = statements.find((text) => text.includes('from "insurance_policies"')) ?? '';
  const start = lock.indexOf('from "insurance_terms"');
  expect(start).toBeGreaterThan(-1);
  return lock.slice(start, lock.indexOf(' for update', start));
}

describe.skipIf(!ON_POSTGRES)('a term delete', () => {
  for (const fast of [true, false]) {
    const path = fast ? 'one statement' : 'transaction path';
    test(
      `locks only the term it deletes, not the terms that survive it (${path})`,
      async () => {
        const termLock = termLockOf(await traced(fast, TERM_DELETE.send));
        expect(termLock).toContain('"insurance_terms"."policy_id" = $');
        expect(termLock).toMatch(/"insurance_terms"."id" in \(\$\d+\) and/);
      },
      SETUP_TIMEOUT_MS
    );
  }
  for (const write of POLICY_WRITES.filter((other) => other !== TERM_DELETE).slice(0, 2)) {
    test(
      `leaves ${write.name} locking every term on the policy`,
      async () => {
        const termLock = termLockOf(await traced(true, write.send));
        expect(termLock).not.toContain('"insurance_terms"."id"');
      },
      SETUP_TIMEOUT_MS
    );
  }
});

const budgets: { routes: Record<string, { postgres: number }> } = await Bun.file(
  `${import.meta.dir}/../../../../query-budgets.json`
).json();

async function preferenceRows(harness: Harness) {
  return (await harness.ctx.sql.all(
    'SELECT currency_unit FROM user_preferences WHERE user_id = ?',
    [harness.ctx.user.id]
  )) as { currency_unit: string }[];
}

describe.skipIf(!ON_POSTGRES)('an insurance write by an account with no preferences row', () => {
  for (const fast of [true, false]) {
    const path = fast ? 'one statement' : 'transaction path';
    for (const write of [POLICY_CREATE, ...POLICY_WRITES]) {
      test(
        `${write.name} creates the default preferences row, then locks it before any insurance row (${path})`,
        async () => {
          h = await seeded();
          const harness = h;
          await activityChecksSettled();
          await harness.ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [
            harness.ctx.user.id,
          ]);
          const trace = await traceOn(harness, fast, write.send);
          const begin = trace.sql.findIndex((text) => /^BEGIN\b/i.test(text));
          const created = trace.sql.findIndex((text) =>
            /insert into "user_preferences"/i.test(text)
          );
          expect(created).toBeGreaterThan(-1);
          expect(created).toBeLessThan(begin);
          const statements = inTransaction(trace.sql);
          expectPreferencesLockedFirst(statements);
          if (write !== POLICY_CREATE) expectPolicyLockOrder(statements);
          if (fast) expect(trace.roundTrips).toBeLessThanOrEqual(budgetOf(write.route));
          expect(await preferenceRows(harness)).toEqual([{ currency_unit: 'USD' }]);
        },
        SETUP_TIMEOUT_MS
      );
    }
  }
});

function budgetOf(route: string): number {
  const budget = budgets.routes[route]?.postgres;
  expect(budget).toBeDefined();
  return budget as number;
}

async function preferencesRow(harness: Harness) {
  const [row] = (await harness.ctx.sql.all('SELECT * FROM user_preferences WHERE user_id = ?', [
    harness.ctx.user.id,
  ])) as Record<string, unknown>[];
  const { created_at, updated_at, ...settings } = row ?? {};
  expect(created_at).not.toBeNull();
  expect(updated_at).not.toBeNull();
  return settings;
}

describe.skipIf(!ON_POSTGRES)('the preferences row an insurance write creates', () => {
  for (const write of [POLICY_CREATE, ...POLICY_WRITES.slice(0, 1)]) {
    test(
      `after ${write.name} matches the row settings would create`,
      async () => {
        h = await seeded();
        const harness = h;
        await activityChecksSettled();
        const removeRow = () =>
          harness.ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [
            harness.ctx.user.id,
          ]);
        await removeRow();
        await repos().preferences.getOrCreate(harness.ctx.user.id);
        const fromSettings = await preferencesRow(harness);
        await removeRow();
        await traceOn(harness, true, write.send);
        expect(await preferencesRow(harness)).toEqual(fromSettings);
      },
      SETUP_TIMEOUT_MS
    );
  }
});

const POLICY_READS: [string, (harness: Harness) => string][] = [
  ['the policy detail', (harness) => `/api/v1/insurance/${harness.policyId}`],
  ['the policy claims', (harness) => `/api/v1/insurance/${harness.policyId}/claims`],
  ['the policy list', () => '/api/v1/insurance'],
  ['the car policies', () => `/api/v1/insurance/vehicles/${A}/policies`],
];

describe('an insurance read by an account with no preferences row', () => {
  for (const method of ['GET', 'HEAD']) {
    for (const [name, path] of POLICY_READS) {
      test(
        `${method} on ${name} leaves the preferences row absent`,
        async () => {
          h = await seeded();
          const harness = h;
          await activityChecksSettled();
          await harness.ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [
            harness.ctx.user.id,
          ]);
          const res = await harness.request(method, path(harness));
          expect(res.status).toBe(200);
          await activityChecksSettled();
          expect(await preferenceRows(harness)).toEqual([]);
        },
        SETUP_TIMEOUT_MS
      );
    }
  }
});

const UTC_PLUS_13 = 'Etc/GMT-13';

async function inflatedTerm(): Promise<{ harness: Harness; path: string; body: object }> {
  const harness = await newHarness();
  await createPolicy(harness, {
    company: 'Recalculated Mutual',
    terms: [
      {
        startDate: '2025-09-30T23:00:00.000Z',
        endDate: '2026-03-31T23:00:00.000Z',
        monthlyCost: 100,
        vehicleCoverage: { vehicleIds: [B, A] },
      },
    ],
  });
  const preview = await harness.request(
    'GET',
    `/api/v1/insurance/${harness.policyId}/premium-recalculations?timeZone=${UTC_PLUS_13}`
  );
  const offers = (await preview.json()) as { data: { revision: string }[] };
  expect(offers.data).toHaveLength(1);
  return {
    harness,
    path: `/api/v1/insurance/${harness.policyId}/terms/${harness.termIds[0]}/premium-recalculation`,
    body: {
      timeZone: UTC_PLUS_13,
      revision: offers.data[0]?.revision,
      storedPremium: 700,
      recalculatedPremium: 600,
    },
  };
}

const lockedCarIds = (targets: readonly LockTarget[]) =>
  targets
    .filter((target) => target.strength === 'share')
    .map((target) => new PgDialect().sqlToQuery(target.rows).params[0]);

describe.skipIf(!ON_POSTGRES)('a premium recalculation', () => {
  for (const fast of [true, false]) {
    const path = fast ? 'one statement' : 'transaction path';
    test(
      `locks the owner's currency, every covered car in id order, the policy and then only its term before it writes (${path})`,
      async () => {
        const confirm = await inflatedTerm();
        h = confirm.harness;
        const harness = h;
        const locks = spyOn(writeStatement, 'policyWriteLocks');
        try {
          const trace = await traceOn(harness, fast, (on) =>
            on.request('POST', confirm.path, confirm.body)
          );
          const statements = inTransaction(trace.sql);
          expectPreferencesLockedFirst(statements);
          expectPolicyLockOrder(statements);
          const lock = statements.find((text) => text.includes('from "insurance_policies"'));
          expect((lock ?? '').split('from "vehicles"')).toHaveLength(3);
          expect(termLockOf(statements)).toMatch(/"insurance_terms"."id" in \(\$\d+\) and/);
          expect(locks).toHaveBeenCalledTimes(1);
          expect(lockedCarIds(locks.mock.results[0]?.value as LockTarget[])).toEqual([A, B]);
          expect(locks.mock.calls[0]?.[3]).toEqual([harness.termIds[0]]);
        } finally {
          locks.mockRestore();
        }
        const audits = await harness.ctx.sql.all(
          "SELECT id FROM audit_events WHERE action = 'insurance.premium_recalculated'"
        );
        expect(audits).toHaveLength(1);
      },
      SETUP_TIMEOUT_MS
    );
  }
});
