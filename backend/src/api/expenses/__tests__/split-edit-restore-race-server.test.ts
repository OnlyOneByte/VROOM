import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppHandle } from '../../../db/handle';
import { permissionOverrides } from '../../../db/schema';
import { AppError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { backupService } from '../../sync/backup';
import { restoreService } from '../../sync/restore';
import * as restoreGrants from '../../sync/restore-grants';

const TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;
const CHANGED_ELSEWHERE =
  'This expense was changed elsewhere. Reload it, then make your change again.';

type Request = Awaited<ReturnType<ServerApp['signIn']>>;
type Financials = 'writable' | 'denied';

async function backendPidOf(db: AppHandle): Promise<number> {
  const [row] = await rawAll<{ pid: number }>(db, sql`select pg_backend_pid() as pid`);
  return row?.pid ?? -1;
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a split edit that waits out a replace restore on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let accounts = 0;
    const spies: { mockRestore: () => void }[] = [];

    beforeAll(async () => {
      server = await openServerApp();
    }, TIMEOUT_MS);

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    afterAll(() => server?.close());

    async function account(role: string): Promise<{ id: string; request: Request }> {
      const id = `split-edit-restore-${role}-${++accounts}`;
      const request = await server.signIn(id);
      expect((await request('PUT', '/api/v1/settings', { currencyUnit: 'USD' })).status).toBe(200);
      return { id, request };
    }

    async function carOf(request: Request, model: string): Promise<string> {
      const res = await request('POST', '/api/v1/vehicles', { make: 'Restore', model, year: 2020 });
      expect(res.status).toBe(201);
      return ((await res.json()) as { data: { id: string } }).data.id;
    }

    async function coOwnerShare(
      owner: Request,
      member: { id: string; request: Request },
      car: string
    ) {
      const invite = await owner('POST', '/api/v1/shares', {
        vehicleId: car,
        email: `${member.id}@vroom.test`,
        level: 'co_owner',
      });
      expect(invite.status, await invite.clone().text()).toBe(201);
      const shareId = ((await invite.json()) as { data: { id: string } }).data.id;
      expect((await member.request('POST', `/api/v1/shares/${shareId}/accept`)).status).toBe(200);
    }

    async function splitOf(request: Request, vehicleIds: string[], extra = {}): Promise<string> {
      const res = await request('POST', '/api/v1/expenses/split', {
        splitConfig: { method: 'even', vehicleIds },
        category: 'financial',
        date: '2024-02-01T00:00:00.000Z',
        totalAmount: 30,
        ...extra,
      });
      expect(res.status, await res.clone().text()).toBe(201);
      return ((await res.json()) as { data: { groupId: string } }).data.groupId;
    }

    const editTo = (request: Request, groupId: string, vehicleIds: string[]) => () =>
      request('PUT', `/api/v1/expenses/split/${groupId}`, {
        splitConfig: { method: 'even', vehicleIds },
        totalAmount: 40,
      }).then(async (res) =>
        res.ok
          ? String(res.status)
          : `${res.status} ${((await res.json()) as { error: { message: string } }).error.message}`
      );

    const legs = (groupId: string) =>
      server.query<Record<string, unknown>>(
        'select id, vehicle_id, expense_amount::int as amount, source_type, source_id from expenses where group_id = ? order by vehicle_id, id',
        [groupId]
      );

    const restoring = (userId: string, zip: Buffer) => () =>
      restoreService.restoreFromBackup(userId, zip, 'replace').then(
        () => 'restored',
        (error: unknown) =>
          error instanceof AppError ? `${error.statusCode} ${error.message}` : String(error)
      );

    function restoreHeldBeforeCommit() {
      const reached = Promise.withResolvers<number>();
      const gate = Promise.withResolvers<void>();
      const unspied = restoreGrants.reapplyVehicleGrants;
      let armed = true;
      spies.push(
        spyOn(restoreGrants, 'reapplyVehicleGrants').mockImplementation(
          async (tx, userId, live) => {
            const report = await unspied(tx, userId, live);
            if (!armed) return report;
            armed = false;
            reached.resolve(await backendPidOf(tx));
            await gate.promise;
            return report;
          }
        ),
        { mockRestore: () => gate.resolve() }
      );
      return { reached: reached.promise, release: () => gate.resolve() };
    }

    async function waitsBehind(holderPid: number): Promise<boolean> {
      const [row] = await server.query<{ blocked: boolean }>(
        'select exists (select 1 from pg_stat_activity where datname = current_database() and ?::int = any(pg_blocking_pids(pid))) as blocked',
        [holderPid]
      );
      return row?.blocked === true;
    }

    async function untilWaitingBehind(holderPid: number, contender: Promise<unknown>) {
      let ended = false;
      contender.then(
        () => {
          ended = true;
        },
        () => {
          ended = true;
        }
      );
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        if (ended) throw new Error('The edit ended before it waited behind the restore');
        if (await waitsBehind(holderPid)) return;
      }
      throw new Error(`No backend waited behind the restore (backend ${holderPid})`);
    }

    async function editBehindHeldRestore(
      ownerId: string,
      zip: Buffer,
      edit: () => Promise<string>
    ): Promise<string[]> {
      const held = restoreHeldBeforeCommit();
      const restored = restoring(ownerId, zip)();
      const restorePid = await Promise.race([held.reached, restored.then(() => -1)]);
      if (restorePid === -1)
        throw new Error(`The restore ended before its gate: ${await restored}`);
      const edited = edit();
      try {
        await untilWaitingBehind(restorePid, edited);
      } finally {
        held.release();
      }
      return [await restored, await edited];
    }

    async function memberEditAcrossRestore(thirdCarFinancials: Financials) {
      const owner = await account('owner');
      const member = await account('member');
      const [a, b, third] = [
        await carOf(owner.request, 'A'),
        await carOf(owner.request, 'B'),
        await carOf(owner.request, 'C'),
      ];
      for (const car of [a, b, third]) await coOwnerShare(owner.request, member, car);
      if (thirdCarFinancials === 'denied') {
        await appContext().asyncDb.insert(permissionOverrides).values({
          userId: member.id,
          scope: 'vehicle',
          scopeId: third,
          permission: 'vehicle.financing.write',
          effect: 'deny',
        });
      }
      const groupId = await splitOf(owner.request, [a, third]);
      const zip = await backupService.exportAsZip(owner.id);
      const backupLegs = await legs(groupId);
      expect(await editTo(owner.request, groupId, [a, b])()).toBe('200');
      const outcomes = await editBehindHeldRestore(
        owner.id,
        zip,
        editTo(member.request, groupId, [a, b])
      );
      const denials = await server.query<{ permission: string }>(
        "select permission from permission_overrides where user_id = ? and effect = 'deny'",
        [member.id]
      );
      return {
        outcomes,
        backupLegs,
        after: await legs(groupId),
        denials: denials.map((row) => row.permission),
        cars: { a, b, third },
      };
    }

    test(
      'refuses a restored leg on a car where the caller may write expenses but not financials',
      async () => {
        const { outcomes, backupLegs, after, denials } = await memberEditAcrossRestore('denied');
        expect({ outcomes, legs: after, denials }).toEqual({
          outcomes: ['restored', `409 ${CHANGED_ELSEWHERE}`],
          legs: backupLegs,
          denials: ['vehicle.financing.write'],
        });
      },
      TIMEOUT_MS
    );

    test(
      'edits the same restored legs when the caller may write financials on every car',
      async () => {
        const { outcomes, after, denials, cars } = await memberEditAcrossRestore('writable');
        expect({
          outcomes,
          denials,
          cars: after.map((leg) => leg.vehicle_id),
          amounts: after.map((leg) => leg.amount),
        }).toEqual({
          outcomes: ['restored', '200'],
          denials: [],
          cars: [cars.a, cars.b].sort(),
          amounts: [2000, 2000],
        });
      },
      TIMEOUT_MS
    );

    async function loanOn(request: Request, vehicleId: string): Promise<string> {
      const loan = await request('POST', `/api/v1/financing/vehicles/${vehicleId}/financing`, {
        financingType: 'loan',
        provider: 'TestBank',
        originalAmount: 20000,
        termMonths: 60,
        startDate: '2024-01-01T00:00:00.000Z',
        paymentAmount: 400,
        apr: 5,
      });
      expect(loan.status, await loan.clone().text()).toBeLessThan(300);
      return ((await loan.json()) as { data: { id: string } }).data.id;
    }

    test(
      'checks a restored source before copying it, and the next backup restores whole',
      async () => {
        const owner = await account('lender');
        const [financed, plain] = [
          await carOf(owner.request, 'Financed'),
          await carOf(owner.request, 'Plain'),
        ];
        const financingId = await loanOn(owner.request, financed);
        const groupId = await splitOf(owner.request, [financed], {
          sourceType: 'financing',
          sourceId: financingId,
        });
        const zip = await backupService.exportAsZip(owner.id);
        const backupLegs = await legs(groupId);
        await server.query(
          'update expenses set source_type = null, source_id = null where group_id = ?',
          [groupId]
        );

        const outcomes = await editBehindHeldRestore(
          owner.id,
          zip,
          editTo(owner.request, groupId, [financed, plain])
        );
        const afterEdit = await legs(groupId);
        const nextBackup = await backupService.exportAsZip(owner.id);
        const restoredAgain = await restoring(owner.id, nextBackup)();

        expect({
          outcomes,
          afterEdit,
          restoredAgain,
          afterRestore: await legs(groupId),
        }).toEqual({
          outcomes: ['restored', `409 ${CHANGED_ELSEWHERE}`],
          afterEdit: backupLegs,
          restoredAgain: 'restored',
          afterRestore: backupLegs,
        });
      },
      TIMEOUT_MS
    );

    test(
      'copies a source the restore unlinked, and the next backup restores whole',
      async () => {
        const owner = await account('unlinked');
        const [financed, plain] = [
          await carOf(owner.request, 'Financed'),
          await carOf(owner.request, 'Plain'),
        ];
        const financingId = await loanOn(owner.request, financed);
        const groupId = await splitOf(owner.request, [financed], { category: 'maintenance' });
        const zip = await backupService.exportAsZip(owner.id);
        await server.query(
          "update expenses set source_type = 'financing', source_id = ? where group_id = ?",
          [financingId, groupId]
        );

        const outcomes = await editBehindHeldRestore(
          owner.id,
          zip,
          editTo(owner.request, groupId, [financed, plain])
        );
        const afterEdit = await legs(groupId);
        const nextBackup = await backupService.exportAsZip(owner.id);
        const restoredAgain = await restoring(owner.id, nextBackup)();

        expect({
          outcomes,
          edited: afterEdit.map((leg) => [
            leg.vehicle_id,
            leg.amount,
            leg.source_type,
            leg.source_id,
          ]),
          restoredAgain,
          afterRestore: await legs(groupId),
        }).toEqual({
          outcomes: ['restored', '200'],
          edited: [financed, plain].sort().map((vehicleId) => [vehicleId, 2000, null, null]),
          restoredAgain: 'restored',
          afterRestore: afterEdit,
        });
      },
      TIMEOUT_MS
    );
  }
);
