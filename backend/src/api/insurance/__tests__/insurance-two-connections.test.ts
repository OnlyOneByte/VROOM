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
import { insuranceOneStatement } from '../one-statement';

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

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'insurance writes from two backend connections on a real Postgres server',
  () => {
    const name = `vroom_insurance_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    let previous: AppContext | undefined;
    let blocker: ReservedSQL;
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
      blocker = await reserve();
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

    async function holdCar(): Promise<void> {
      await blocker.unsafe('BEGIN');
      await blocker.unsafe('select 1 from vehicles where id = $1 for update', [CAR]);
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

    test(
      'of two overlapping renewals that read the policy before either saved, only one is kept',
      async () => {
        const { policyId } = await newPolicy();
        await holdCar();
        const renewals = [
          send(
            'POST',
            `/api/v1/insurance/${policyId}/terms`,
            term('2025-01-01', '2026-01-01', 1200)
          ),
          send(
            'POST',
            `/api/v1/insurance/${policyId}/terms`,
            term('2025-02-01', '2026-02-01', 1300)
          ),
        ];
        const bothWaiting = await untilWaiters(2);
        await blocker.unsafe('COMMIT');
        const statuses = (await Promise.all(renewals)).map((res) => res.status).sort();
        expect(bothWaiting, 'both renewals waited behind the held car').toBe(true);
        expect(statuses.filter((status) => status === 201)).toHaveLength(1);
        expect(statuses.filter((status) => status >= 400)).toHaveLength(1);
        const terms = (await watcher.unsafe('select id from insurance_terms where policy_id = $1', [
          policyId,
        ])) as { id: string }[];
        expect(terms).toHaveLength(2);
        const premiums = await premiumRows(policyId);
        expect(premiums).toHaveLength(2);
        expect(new Set(premiums.map((row) => row.source_id))).toEqual(
          new Set(terms.map((row) => row.id))
        );
        expect(await orphanedPremiums()).toBe(0);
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

    async function editAcrossSecond(): Promise<{ startSecond: number; body: unknown }> {
      const { policyId, termId } = await newPolicy();
      while (Date.now() % 1000 < 50 || Date.now() % 1000 > 250) await sleep(5);
      const startSecond = Math.floor(Date.now() / 1000);
      await holdCar();
      const edit = send('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
        agentPhone: '555-0100',
        vehicleCoverage: { vehicleIds: [CAR] },
      });
      expect(await untilWaiters(1)).toBe(true);
      await sleep((startSecond + 1) * 1000 + 300 - Date.now());
      await blocker.unsafe('COMMIT');
      const res = await edit;
      expect(res.status).toBe(200);
      return { startSecond, body: await res.json() };
    }

    async function savedSeconds(body: unknown) {
      const data = (body as { data: { id: string; updatedAt: string; terms: unknown[] } }).data;
      const [termRow] = (await watcher.unsafe(
        'select updated_at from insurance_terms where policy_id = $1',
        [data.id]
      )) as { updated_at: string }[];
      const [policyRow] = (await watcher.unsafe(
        'select updated_at from insurance_policies where id = $1',
        [data.id]
      )) as { updated_at: string }[];
      const returnedTerm = data.terms[0] as { updatedAt: string };
      return {
        term: Number(termRow?.updated_at),
        policy: Number(policyRow?.updated_at),
        returnedTerm: Date.parse(returnedTerm.updatedAt) / 1000,
        returnedPolicy: Date.parse(data.updatedAt) / 1000,
      };
    }

    for (const fast of [true, false]) {
      test(
        `a term edit that waits on a car stamps the term before and the policy after the wait (${fast ? 'one statement' : 'transaction path'})`,
        async () => {
          const forced = fast
            ? null
            : spyOn(insuranceOneStatement, 'applies').mockReturnValue(false);
          try {
            const { startSecond, body } = await editAcrossSecond();
            expect(await savedSeconds(body)).toEqual({
              term: startSecond,
              policy: startSecond + 1,
              returnedTerm: startSecond,
              returnedPolicy: startSecond + 1,
            });
          } finally {
            forced?.mockRestore();
          }
        },
        TEST_TIMEOUT_MS
      );
    }
  }
);
