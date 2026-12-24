import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { app } from '../../../app';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
  repos,
} from '../../../app-context';
import { openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { serverSettings, users, vehicles } from '../../../db/schema';
import { assignServerRole, syncBuiltInRoles } from '../../../permissions/grants';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import * as fastWrites from '../fast-writes';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;
const CAR = 'two-conn-car';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const OVERLAP = 'This term overlaps another term on this policy for the same vehicle';

function fallBackFirst(count: number) {
  const applyPlan = fastWrites.applyPlan;
  let left = count;
  return spyOn(fastWrites, 'applyPlan').mockImplementation(async (...args) => {
    if (left > 0) {
      left -= 1;
      return null;
    }
    return applyPlan(...args);
  });
}

function pauseFirstCallAfter<T extends object, K extends keyof T & string>(target: T, method: K) {
  const reached = gate();
  const resume = gate();
  const original = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
  let paused = false;
  const spy = spyOn(target, method as never).mockImplementation((async (...args: unknown[]) => {
    const result = await original(...args);
    if (!paused) {
      paused = true;
      reached.open();
      await resume.opened;
    }
    return result;
  }) as never);
  return {
    reached: reached.opened,
    resume: resume.open,
    restore: () => {
      resume.open();
      spy.mockRestore();
    },
  };
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'insurance writes from two backend connections on a real Postgres server',
  () => {
    const name = `vroom_insurance_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    let previous: AppContext | undefined;
    let watcher: ReservedSQL;
    let cookie = '';
    let serial = 0;
    const userId = 'two-conn-user';

    async function reserve(): Promise<ReservedSQL> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return reserved;
    }

    beforeAll(async () => {
      try {
        previous = appContext();
      } catch {
        previous = undefined;
      }
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 1).migrate();
      const pooled = openAsyncPostgres(
        await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 4).connect()
      );
      installAppContext(createPostgresAppContext(pooled.db));
      const db = appContext().asyncDb;
      await syncBuiltInRoles(db);
      await db
        .insert(users)
        .values({ id: userId, email: 'two-conn@vroom.test', displayName: 'Two' });
      await assignServerRole(db, userId, 'member');
      await db
        .insert(serverSettings)
        .values({ id: 1, signupMode: 'open', setupCompletedAt: new Date() })
        .onConflictDoNothing();
      await db.insert(vehicles).values({ id: CAR, userId, make: 'Two', model: 'Car', year: 2020 });
      const session = await appContext().lucia.createSession(userId, {});
      const sessionCookie = appContext().lucia.createSessionCookie(session.id);
      cookie = `${sessionCookie.name}=${sessionCookie.value}`;
      watcher = await reserve();
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (previous) installAppContext(previous);
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    const send = (method: string, path: string, body?: unknown) =>
      sendSweepCall(app, cookie, method, path, body === undefined ? {} : { body });

    const term = (start: string, end: string, totalCost: number) => ({
      startDate: `${start}T00:00:00.000Z`,
      endDate: `${end}T00:00:00.000Z`,
      totalCost,
      vehicleCoverage: { vehicleIds: [CAR] },
    });

    async function newPolicy(): Promise<{ policyId: string; termId: string }> {
      const res = await send('POST', '/api/v1/insurance', {
        company: `Two Mutual ${++serial}`,
        terms: [term('2024-01-01', '2025-01-01', 1000)],
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { data: { id: string; terms: { id: string }[] } };
      return { policyId: body.data.id, termId: body.data.terms[0]?.id as string };
    }

    async function lockWaiters(): Promise<number> {
      const rows = (await watcher.unsafe(
        "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"
      )) as { n: number }[];
      return rows[0]?.n ?? 0;
    }

    async function untilWaiters(count: number, settled?: () => boolean): Promise<boolean> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        if ((await lockWaiters()) >= count) return true;
        if (settled?.()) return false;
        await sleep(20);
      }
      return false;
    }

    async function premiumRows(policyId: string) {
      return (await watcher.unsafe(
        "select e.source_id, e.expense_amount from expenses e join insurance_terms t on t.id = e.source_id where e.source_type = 'insurance_term' and t.policy_id = $1",
        [policyId]
      )) as { source_id: string; expense_amount: number }[];
    }

    async function orphanedPremiums(): Promise<number> {
      const rows = (await watcher.unsafe(
        "select count(*)::int as n from expenses where source_type = 'insurance_term' and source_id not in (select id from insurance_terms)"
      )) as { n: number }[];
      return rows[0]?.n ?? 0;
    }

    async function waitingStatement(settled: () => boolean): Promise<string> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const rows = (await watcher.unsafe(
          "select query from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"
        )) as { query: string }[];
        if (rows[0]) return rows[0].query;
        if (settled()) return '';
        await sleep(20);
      }
      return '';
    }

    function expectBlockedOnPolicyLock(statement: string) {
      expect(statement).toContain('"insurance_policies"');
      expect(statement.toLowerCase()).toContain('for update');
    }

    async function termRows(policyId: string) {
      return (await watcher.unsafe(
        'select id, total_cost, agent_phone from insurance_terms where policy_id = $1',
        [policyId]
      )) as { id: string; total_cost: number | string; agent_phone: string | null }[];
    }

    async function expectOneRenewalKept(policyId: string, first: Response, second: Response) {
      expect(first.status).toBe(201);
      expect(second.status).toBe(400);
      const rejected = (await second.json()) as { error: { message: string } };
      expect(rejected.error.message).toBe(OVERLAP);
      const terms = await termRows(policyId);
      expect(terms).toHaveLength(2);
      const premiums = await premiumRows(policyId);
      expect(premiums).toHaveLength(2);
      expect(new Set(premiums.map((row) => row.source_id))).toEqual(
        new Set(terms.map((row) => row.id))
      );
      expect(await orphanedPremiums()).toBe(0);
    }

    for (const secondFallsBack of [false, true]) {
      test(
        `a renewal that overlaps an uncommitted renewal waits for it and is then rejected (${secondFallsBack ? 'both on the transaction path' : 'second in one statement'})`,
        async () => {
          const { policyId } = await newPolicy();
          const fallbacks = fallBackFirst(secondFallsBack ? 2 : 1);
          const firstWritten = pauseFirstCallAfter(repos().insurancePolicies, 'addTerm');
          try {
            const first = send(
              'POST',
              `/api/v1/insurance/${policyId}/terms`,
              term('2025-01-01', '2026-01-01', 1200)
            );
            await firstWritten.reached;
            let settled = false;
            const second = send(
              'POST',
              `/api/v1/insurance/${policyId}/terms`,
              term('2025-02-01', '2026-02-01', 1300)
            ).finally(() => {
              settled = true;
            });
            const blocked = await waitingStatement(() => settled);
            firstWritten.resume();
            const [kept, rejected] = await Promise.all([first, second]);
            expectBlockedOnPolicyLock(blocked);
            await expectOneRenewalKept(policyId, kept, rejected);
          } finally {
            firstWritten.restore();
            fallbacks.mockRestore();
          }
        },
        TEST_TIMEOUT_MS
      );
    }

    test(
      'a policy delete waits for a term edit on the transaction path that holds the policy',
      async () => {
        const { policyId, termId } = await newPolicy();
        const fallbacks = fallBackFirst(1);
        const editRead = pauseFirstCallAfter(repos().expenses, 'findBySource');
        try {
          const edit = send('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
            agentPhone: '555-0100',
          });
          await editRead.reached;
          let settled = false;
          const deleting = send('DELETE', `/api/v1/insurance/${policyId}`).finally(() => {
            settled = true;
          });
          const blocked = await waitingStatement(() => settled);
          editRead.resume();
          const [edited, deleted] = await Promise.all([edit, deleting]);
          expectBlockedOnPolicyLock(blocked);
          expect(edited.status).toBe(200);
          expect(deleted.status).toBe(200);
          expect(await termRows(policyId)).toHaveLength(0);
          expect(await orphanedPremiums()).toBe(0);
        } finally {
          editRead.restore();
          fallbacks.mockRestore();
        }
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a reprice waits for a contact edit on the transaction path that read the old premium',
      async () => {
        const { policyId, termId } = await newPolicy();
        const [before] = await termRows(policyId);
        const fallbacks = fallBackFirst(1);
        const editRead = pauseFirstCallAfter(repos().expenses, 'findBySource');
        try {
          const edit = send('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
            agentPhone: '555-0100',
          });
          await editRead.reached;
          let settled = false;
          const reprice = send('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
            totalCost: 1500,
          }).finally(() => {
            settled = true;
          });
          const blocked = await waitingStatement(() => settled);
          editRead.resume();
          const [edited, repriced] = await Promise.all([edit, reprice]);
          expectBlockedOnPolicyLock(blocked);
          expect(edited.status).toBe(200);
          expect(repriced.status).toBe(200);
          const [after] = await termRows(policyId);
          expect(after?.agent_phone).toBe('555-0100');
          expect(Number(after?.total_cost)).not.toBe(Number(before?.total_cost));
          const premiums = await premiumRows(policyId);
          expect(premiums.reduce((sum, row) => sum + Number(row.expense_amount), 0)).toBe(
            Number(after?.total_cost)
          );
        } finally {
          editRead.restore();
          fallbacks.mockRestore();
        }
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a policy delete that falls back to the transaction path holds the policy until it commits',
      async () => {
        const { policyId } = await newPolicy();
        const policies = repos().insurancePolicies;
        const claims = repos().insuranceClaims;
        const fallback = spyOn(policies, 'deleteWithChildren').mockResolvedValue(null);
        const reached = gate();
        const resume = gate();
        const findByPolicyId = claims.findByPolicyId.bind(claims);
        const paused = spyOn(claims, 'findByPolicyId').mockImplementation(async (id) => {
          reached.open();
          await resume.opened;
          return findByPolicyId(id);
        });
        try {
          const deleting = send('DELETE', `/api/v1/insurance/${policyId}`);
          await reached.opened;
          let renewed = false;
          const renewal = send(
            'POST',
            `/api/v1/insurance/${policyId}/terms`,
            term('2025-01-01', '2026-01-01', 1200)
          ).finally(() => {
            renewed = true;
          });
          const waited = await untilWaiters(1, () => renewed);
          resume.open();
          const [deleted, added] = await Promise.all([deleting, renewal]);
          expect(waited, 'the renewal waited for the delete').toBe(true);
          expect(deleted.status).toBe(200);
          expect(added.status).toBe(404);
          expect(await orphanedPremiums()).toBe(0);
        } finally {
          resume.open();
          paused.mockRestore();
          fallback.mockRestore();
        }
      },
      TEST_TIMEOUT_MS
    );
  }
);
