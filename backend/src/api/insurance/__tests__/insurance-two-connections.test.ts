import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { app } from '../../../app';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
  repos,
} from '../../../app-context';
import { openAsyncPostgres, type PgConnection } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { serverSettings, users, vehicles } from '../../../db/schema';
import { assignServerRole, syncBuiltInRoles } from '../../../permissions/grants';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import * as currencyRescale from '../../settings/currency-rescale';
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

function pauseFirstCallBefore<T extends object, K extends keyof T & string>(target: T, method: K) {
  const reached = gate();
  const resume = gate();
  const original = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
  let paused = false;
  const spy = spyOn(target, method as never).mockImplementation((async (...args: unknown[]) => {
    if (!paused) {
      paused = true;
      reached.open();
      await resume.opened;
    }
    return original(...args);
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

const PATHS: [string, boolean][] = [
  ['one statement', false],
  ['transaction path', true],
];

interface Pipelined {
  pipeline(lock: SQL, write: SQL): Promise<Record<string, unknown>[]>;
  transaction<T>(callback: () => Promise<T>): Promise<T>;
}

const isoSeconds = (at: string | undefined) => Math.floor(Date.parse(at ?? '') / 1000);

const DEADLOCK = '40P01';

function sqlState(error: unknown): string {
  const { errno, code } = error as { errno?: unknown; code?: unknown };
  if (typeof errno === 'string') return errno;
  return typeof code === 'string' ? code : String(error);
}

function recordingServerErrors(connection: PgConnection, errors: string[]): PgConnection {
  return {
    async query(text, params, rowMode) {
      try {
        return await connection.query(text, params, rowMode);
      } catch (error) {
        errors.push(sqlState(error));
        throw error;
      }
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
    const serverErrors: string[] = [];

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
      const connected = await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 4).connect();
      const pooled = openAsyncPostgres(
        (Array.isArray(connected) ? connected : [connected]).map((connection) =>
          recordingServerErrors(connection, serverErrors)
        )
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

    async function storedStamps(policyId: string, termId: string) {
      const [policy] = (await watcher.unsafe(
        'select updated_at from insurance_policies where id = $1',
        [policyId]
      )) as { updated_at: number | string }[];
      const [term] = (await watcher.unsafe('select updated_at from insurance_terms where id = $1', [
        termId,
      ])) as { updated_at: number | string }[];
      return { storedPolicy: Number(policy?.updated_at), storedTerm: Number(term?.updated_at) };
    }

    async function serverSecond(connection: ReservedSQL): Promise<number> {
      const rows = (await connection.unsafe(
        'select cast(floor(extract(epoch from clock_timestamp())) as bigint) as at'
      )) as { at: number | string }[];
      return Number(rows[0]?.at);
    }

    async function latestSecond(connection: ReservedSQL): Promise<number> {
      return Math.max(Math.floor(Date.now() / 1000), await serverSecond(connection));
    }

    async function untilBothClocksPass(connection: ReservedSQL, second: number): Promise<void> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const local = Math.floor(Date.now() / 1000);
        if (local > second && (await serverSecond(connection)) > second) return;
        await sleep(20);
      }
      throw new Error('the clocks did not move past the held second');
    }

    for (const [path, fallsBack] of PATHS) {
      test(
        `a term edit held behind an uncommitted policy lock stamps both rows after that commit (${path})`,
        async () => {
          const { policyId, termId } = await newPolicy();
          const fallbacks = fallsBack ? fallBackFirst(1) : null;
          const holder = await reserve();
          try {
            await holder.unsafe('begin');
            await holder.unsafe('select 1 from insurance_policies where id = $1 for update', [
              policyId,
            ]);
            let settled = false;
            const edit = send('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
              totalCost: 1500,
            }).finally(() => {
              settled = true;
            });
            const waited = await untilWaiters(1, () => settled);
            const blockedAt = await latestSecond(holder);
            await untilBothClocksPass(holder, blockedAt);
            await holder.unsafe('commit');
            const res = await edit;
            expect(waited, 'the edit waited for the held policy lock').toBe(true);
            const body = (await res.json()) as {
              data: { updatedAt: string; terms: { id: string; updatedAt: string }[] };
            };
            expect(res.status, JSON.stringify(body)).toBe(200);
            const stamps = {
              returnedPolicy: isoSeconds(body.data.updatedAt),
              returnedTerm: isoSeconds(body.data.terms.find((t) => t.id === termId)?.updatedAt),
              ...(await storedStamps(policyId, termId)),
            };
            expect(new Set(Object.values(stamps)).size, JSON.stringify(stamps)).toBe(1);
            expect(stamps.storedTerm).toBeGreaterThan(blockedAt);
          } finally {
            await holder.unsafe('rollback').catch(() => undefined);
            fallbacks?.mockRestore();
          }
        },
        TEST_TIMEOUT_MS
      );
    }

    async function setCurrency(code: string): Promise<void> {
      const res = await send('PUT', '/api/v1/settings', { currencyUnit: code });
      expect(res.status).toBe(200);
    }

    async function ownerCurrencyNow(): Promise<string | undefined> {
      const rows = (await watcher.unsafe(
        'select currency_unit from user_preferences where user_id = $1',
        [userId]
      )) as { currency_unit: string }[];
      return rows[0]?.currency_unit;
    }

    async function expectPremiumsInOneCurrency(policyId: string, termId: string, total: number) {
      expect(await ownerCurrencyNow()).toBe('JPY');
      const terms = await termRows(policyId);
      const edited = terms.find((row) => row.id === termId);
      expect(Number(edited?.total_cost)).toBe(total);
      const premiums = (await premiumRows(policyId)).filter((row) => row.source_id === termId);
      expect(premiums.length).toBeGreaterThan(0);
      expect(premiums.reduce((sum, row) => sum + Number(row.expense_amount), 0)).toBe(total);
    }

    async function raceCurrencyChange(edit: () => Promise<Response>) {
      const rescaling = pauseFirstCallBefore(currencyRescale, 'rescaleOwnedMoney');
      try {
        const changing = send('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
        await rescaling.reached;
        let settled = false;
        const editing = edit().finally(() => {
          settled = true;
        });
        const blocked = await waitingStatement(() => settled);
        rescaling.resume();
        const [changed, edited] = await Promise.all([changing, editing]);
        return { blocked, changed, edited };
      } finally {
        rescaling.restore();
      }
    }

    for (const [path, fallsBack] of PATHS) {
      test(
        `a priced term edit that races a currency change waits for it and leaves the premiums in one currency (${path})`,
        async () => {
          await setCurrency('USD');
          const { policyId, termId } = await newPolicy();
          const fallbacks = fallsBack ? fallBackFirst(1) : null;
          try {
            const { blocked, changed, edited } = await raceCurrencyChange(() =>
              send('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, { totalCost: 1500 })
            );
            expect(blocked).toContain('"user_preferences"');
            expect(changed.status).toBe(200);
            expect(edited.status).toBe(409);
            await expectPremiumsInOneCurrency(policyId, termId, 1000);
          } finally {
            fallbacks?.mockRestore();
            await setCurrency('USD');
          }
        },
        TEST_TIMEOUT_MS
      );
    }

    test(
      'a contact edit of a term whose only car was deleted waits for a currency change instead of deadlocking',
      async () => {
        await setCurrency('USD');
        const car = `two-conn-gone-${++serial}`;
        await appContext()
          .asyncDb.insert(vehicles)
          .values({ id: car, userId, make: 'Gone', model: 'Car', year: 2019 });
        const created = await send('POST', '/api/v1/insurance', {
          company: `Gone Mutual ${serial}`,
          terms: [
            { ...term('2024-01-01', '2025-01-01', 1000), vehicleCoverage: { vehicleIds: [car] } },
          ],
        });
        expect(created.status).toBe(201);
        const body = (await created.json()) as { data: { id: string; terms: { id: string }[] } };
        const policyId = body.data.id;
        const termId = body.data.terms[0]?.id as string;
        expect((await send('DELETE', `/api/v1/vehicles/${car}`)).status).toBe(200);
        expect(await termRows(policyId)).toHaveLength(1);
        try {
          const { blocked, changed, edited } = await raceCurrencyChange(() =>
            send('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
              agentPhone: '555-0101',
            })
          );
          expect(blocked).toContain('"user_preferences"');
          expect(changed.status).toBe(200);
          expect([200, 409]).toContain(edited.status);
          expect(await ownerCurrencyNow()).toBe('JPY');
        } finally {
          await setCurrency('USD');
        }
      },
      TEST_TIMEOUT_MS
    );

    async function removePremiums(termIds: readonly string[]) {
      await watcher.unsafe(
        "delete from expenses where source_type = 'insurance_term' and source_id in ($1, $2)",
        [...termIds]
      );
    }

    async function policyWithClaimOnFirstTerm() {
      const { policyId, termId } = await newPolicy();
      const renewed = await send(
        'POST',
        `/api/v1/insurance/${policyId}/terms`,
        term('2025-01-01', '2026-01-01', 1100)
      );
      expect(renewed.status).toBe(201);
      const renewal = (await renewed.json()) as { data: { terms: { id: string }[] } };
      const nextTermId = renewal.data.terms.find((t) => t.id !== termId)?.id as string;
      const filed = await send('POST', `/api/v1/insurance/${policyId}/claims`, {
        claimDate: '2024-03-01',
        claimType: 'collision',
        payoutAmount: 400,
        termId,
        vehicleId: CAR,
      });
      expect(filed.status).toBe(201);
      const claimId = ((await filed.json()) as { data: { id: string } }).data.id;
      return { policyId, termIds: [termId, nextTermId], nextTermId, claimId };
    }

    for (const [path, fallsBack] of PATHS) {
      test(
        `a claim moved to another term waits for a held policy delete instead of deadlocking (${path})`,
        async () => {
          const { policyId, termIds, nextTermId, claimId } = await policyWithClaimOnFirstTerm();
          const fallbacks = fallsBack
            ? spyOn(fastWrites, 'updateClaimInOneStatement').mockResolvedValueOnce(null)
            : null;
          const holder = await reserve();
          try {
            await holder.unsafe('begin');
            await holder.unsafe('select 1 from insurance_policies where id = $1 for update', [
              policyId,
            ]);
            await holder.unsafe('select 1 from insurance_terms where policy_id = $1 for update', [
              policyId,
            ]);
            let settled = false;
            const moving = send('PUT', `/api/v1/insurance/${policyId}/claims/${claimId}`, {
              termId: nextTermId,
            }).finally(() => {
              settled = true;
            });
            const blocked = await waitingStatement(() => settled);
            await holder.unsafe('delete from insurance_policies where id = $1', [policyId]);
            await holder.unsafe('commit');
            const moved = await moving;
            expectBlockedOnPolicyLock(blocked);
            expect(moved.status).toBe(404);
            expect(await termRows(policyId)).toHaveLength(0);
          } finally {
            await holder.unsafe('rollback').catch(() => undefined);
            fallbacks?.mockRestore();
            await removePremiums(termIds);
          }
        },
        TEST_TIMEOUT_MS
      );
    }

    function pauseTermDeleteAfterLocks(fallsBack: boolean) {
      if (fallsBack) {
        const fallbacks = fallBackFirst(1);
        const paused = pauseFirstCallBefore(repos().insurancePolicies, 'deleteTerm');
        return {
          ...paused,
          restore: () => {
            paused.restore();
            fallbacks.mockRestore();
          },
        };
      }
      const reached = gate();
      const resume = gate();
      const db = appContext().asyncDb as unknown as Pipelined;
      const pipeline = db.pipeline.bind(db);
      let paused = false;
      const spy = spyOn(db, 'pipeline').mockImplementation(async (lock, write) => {
        if (
          paused ||
          !new PgDialect().sqlToQuery(write).sql.includes('delete from "insurance_terms"')
        ) {
          return pipeline(lock, write);
        }
        paused = true;
        return db.transaction(async () => {
          await rawAll(db as never, lock);
          reached.open();
          await resume.opened;
          return rawAll<Record<string, unknown>>(db as never, write);
        });
      });
      return {
        reached: reached.opened,
        resume: resume.open,
        restore: () => {
          resume.open();
          spy.mockRestore();
        },
      };
    }

    async function keyShareFree(termId: string): Promise<boolean> {
      try {
        await watcher.unsafe('select 1 from insurance_terms where id = $1 for key share nowait', [
          termId,
        ]);
        return true;
      } catch (error) {
        if (String((error as Error).message).includes('could not obtain lock')) return false;
        throw error;
      }
    }

    async function movedClaimState(
      fixture: { policyId: string; termIds: string[]; nextTermId: string; claimId: string },
      responses: Response[]
    ) {
      const role = (id: unknown) =>
        id === fixture.nextTermId ? 'surviving' : id === fixture.termIds[0] ? 'deleted' : id;
      const [claim] = (await watcher.unsafe(
        'select term_id, vehicle_id, payout_amount from insurance_claims where id = $1',
        [fixture.claimId]
      )) as { term_id: string | null; vehicle_id: string | null; payout_amount: unknown }[];
      const premiums = await premiumRows(fixture.policyId);
      return {
        statuses: responses.map((res) => res.status),
        terms: (await termRows(fixture.policyId)).map((row) => role(row.id)),
        claim: { ...claim, term_id: role(claim?.term_id) },
        premiums: premiums.map((row) => [role(row.source_id), Number(row.expense_amount)]),
        orphaned: await orphanedPremiums(),
      };
    }

    test('every server error on the backend connections is recorded with its SQLSTATE', async () => {
      serverErrors.length = 0;
      await rawAll(appContext().asyncDb as never, sql`select 1 / 0`).catch(() => undefined);
      expect(serverErrors).toEqual(['22012']);
    });

    for (const [path, fallsBack] of PATHS) {
      test(
        `a term delete holds only its own term, so a claim moved to a surviving term waits for it instead of deadlocking (${path})`,
        async () => {
          const serialFixture = await policyWithClaimOnFirstTerm();
          const serialDelete = await send(
            'DELETE',
            `/api/v1/insurance/${serialFixture.policyId}/terms/${serialFixture.termIds[0]}`
          );
          const serialMove = await send(
            'PUT',
            `/api/v1/insurance/${serialFixture.policyId}/claims/${serialFixture.claimId}`,
            { termId: serialFixture.nextTermId }
          );
          const serialState = await movedClaimState(serialFixture, [serialDelete, serialMove]);

          const fixture = await policyWithClaimOnFirstTerm();
          const { policyId, termIds, nextTermId, claimId } = fixture;
          const deletion = pauseTermDeleteAfterLocks(fallsBack);
          serverErrors.length = 0;
          try {
            const deleting = send('DELETE', `/api/v1/insurance/${policyId}/terms/${termIds[0]}`);
            await deletion.reached;
            const survivingFree = await keyShareFree(nextTermId);
            const deletedFree = await keyShareFree(termIds[0] as string);
            let settled = false;
            const moving = send('PUT', `/api/v1/insurance/${policyId}/claims/${claimId}`, {
              termId: nextTermId,
            }).finally(() => {
              settled = true;
            });
            const blocked = await waitingStatement(() => settled);
            deletion.resume();
            const [deleted, moved] = await Promise.all([deleting, moving]);
            expect(serverErrors, 'no attempt, first or retried, hit a deadlock').not.toContain(
              DEADLOCK
            );
            expect(survivingFree, 'the surviving term is free for a foreign-key check').toBe(true);
            expect(deletedFree, 'the deleted term is held').toBe(false);
            expectBlockedOnPolicyLock(blocked);
            expect(blocked).not.toContain('"insurance_claims"');
            expect(deleted.status).toBe(200);
            expect(moved.status, await moved.clone().text()).toBe(200);
            const movedBody = (await moved.json()) as { data: { termId: string | null } };
            expect(movedBody.data.termId).toBe(nextTermId);
            expect(await movedClaimState(fixture, [deleted, moved])).toEqual(serialState);
          } finally {
            deletion.restore();
          }
        },
        TEST_TIMEOUT_MS
      );
    }

    async function accountWithoutPreferences(): Promise<{ id: string; cookie: string }> {
      const id = `two-conn-fresh-${++serial}`;
      const db = appContext().asyncDb;
      await db.insert(users).values({ id, email: `${id}@vroom.test`, displayName: 'Fresh' });
      await assignServerRole(db, id, 'member');
      await db
        .insert(vehicles)
        .values({ id: `${id}-car`, userId: id, make: 'F', model: 'C', year: 2021 });
      const session = await appContext().lucia.createSession(id, {});
      const sessionCookie = appContext().lucia.createSessionCookie(session.id);
      return { id, cookie: `${sessionCookie.name}=${sessionCookie.value}` };
    }

    test(
      'a first policy on the transaction path that races the first currency change ends in the new currency',
      async () => {
        const fresh = await accountWithoutPreferences();
        const sendAs = (method: string, path: string, body: unknown) =>
          sendSweepCall(app, fresh.cookie, method, path, { body });
        const fallbacks = fallBackFirst(1);
        const priced = pauseFirstCallAfter(repos().preferences, 'lockedMoneyScale');
        try {
          const creating = sendAs('POST', '/api/v1/insurance', {
            company: `Fresh Mutual ${serial}`,
            terms: [
              {
                ...term('2024-01-01', '2025-01-01', 1000),
                vehicleCoverage: { vehicleIds: [`${fresh.id}-car`] },
              },
            ],
          });
          await priced.reached;
          let settled = false;
          const changing = sendAs('PUT', '/api/v1/settings', { currencyUnit: 'JPY' }).finally(
            () => {
              settled = true;
            }
          );
          const blocked = await waitingStatement(() => settled);
          priced.resume();
          const [created, changed] = await Promise.all([creating, changing]);
          expect(blocked).toContain('"user_preferences"');
          expect(created.status).toBe(201);
          expect(changed.status).toBe(200);
          const policyId = ((await created.json()) as { data: { id: string } }).data.id;
          const [currency] = (await watcher.unsafe(
            'select currency_unit from user_preferences where user_id = $1',
            [fresh.id]
          )) as { currency_unit: string }[];
          expect(currency?.currency_unit).toBe('JPY');
          const terms = await termRows(policyId);
          expect(terms.map((row) => Number(row.total_cost))).toEqual([1000]);
          const premiums = await premiumRows(policyId);
          expect(premiums.reduce((sum, row) => sum + Number(row.expense_amount), 0)).toBe(1000);
        } finally {
          priced.restore();
          fallbacks.mockRestore();
        }
      },
      TEST_TIMEOUT_MS
    );
  }
);
