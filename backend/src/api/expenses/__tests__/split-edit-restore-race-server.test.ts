import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { AppError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { backupService } from '../../sync/backup';
import { restoreService } from '../../sync/restore';

const TIMEOUT_MS = 30_000;
const CHANGED_ELSEWHERE =
  'This expense was changed elsewhere. Reload it, then make your change again.';

type Request = Awaited<ReturnType<ServerApp['signIn']>>;
type ShareLevel = 'editor' | 'co_owner';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a split edit that waits out a replace restore on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let accounts = 0;

    beforeAll(async () => {
      server = await openServerApp();
    }, TIMEOUT_MS);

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

    async function share(owner: Request, memberId: string, vehicleId: string, level: ShareLevel) {
      const invite = await owner('POST', '/api/v1/shares', {
        vehicleId,
        email: `${memberId}@vroom.test`,
        level,
      });
      expect(invite.status, await invite.clone().text()).toBe(201);
      return ((await invite.json()) as { data: { id: string } }).data.id;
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

    const behindWaiters =
      <T>(count: number, run: () => Promise<T>) =>
      async () => {
        await server.untilBlocked(count);
        return run();
      };

    const whileOwnerSettingsHeld = (ownerId: string, runs: (() => Promise<string>)[]) =>
      server.whileHolding(
        'select 1 from user_preferences where user_id = ? for update',
        [ownerId],
        runs,
        0,
        2
      );

    async function memberEditAcrossRestore(thirdCarLevel: ShareLevel) {
      const owner = await account('owner');
      const member = await account('member');
      const [a, b, third] = [
        await carOf(owner.request, 'A'),
        await carOf(owner.request, 'B'),
        await carOf(owner.request, 'C'),
      ];
      for (const [car, level] of [
        [a, 'co_owner'],
        [b, 'co_owner'],
        [third, thirdCarLevel],
      ] as const) {
        const shareId = await share(owner.request, member.id, car, level);
        expect((await member.request('POST', `/api/v1/shares/${shareId}/accept`)).status).toBe(200);
      }
      const groupId = await splitOf(owner.request, [a, third]);
      const zip = await backupService.exportAsZip(owner.id);
      const backupLegs = await legs(groupId);
      expect(await editTo(owner.request, groupId, [a, b])()).toBe('200');
      const outcomes = await whileOwnerSettingsHeld(owner.id, [
        restoring(owner.id, zip),
        behindWaiters(1, editTo(member.request, groupId, [a, b])),
      ]);
      return { outcomes, backupLegs, after: await legs(groupId), cars: { a, b, third } };
    }

    test(
      'refuses restored legs the caller may not write',
      async () => {
        const { outcomes, backupLegs, after } = await memberEditAcrossRestore('editor');
        expect({ outcomes, legs: after }).toEqual({
          outcomes: ['restored', `409 ${CHANGED_ELSEWHERE}`],
          legs: backupLegs,
        });
      },
      TIMEOUT_MS
    );

    test(
      'edits the restored legs when the caller may write them',
      async () => {
        const { outcomes, after, cars } = await memberEditAcrossRestore('co_owner');
        expect({
          outcomes,
          cars: after.map((leg) => leg.vehicle_id),
          amounts: after.map((leg) => leg.amount),
        }).toEqual({
          outcomes: ['restored', '200'],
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

        const outcomes = await whileOwnerSettingsHeld(owner.id, [
          restoring(owner.id, zip),
          behindWaiters(1, editTo(owner.request, groupId, [financed, plain])),
        ]);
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

        const outcomes = await whileOwnerSettingsHeld(owner.id, [
          restoring(owner.id, zip),
          behindWaiters(1, editTo(owner.request, groupId, [financed, plain])),
        ]);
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
