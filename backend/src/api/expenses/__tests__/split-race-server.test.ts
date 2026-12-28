import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { updatePreferencesWithCurrency } from '../../settings/repository';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'split expense edits that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    const cars: string[] = [];

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn('split-owner');
      for (const model of ['A', 'B', 'C']) {
        const res = await owner('POST', '/api/v1/vehicles', { make: 'Split', model, year: 2021 });
        cars.push(((await res.json()) as { data: { id: string } }).data.id);
      }
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function split(vehicleIds: string[]) {
      const res = await owner('POST', '/api/v1/expenses/split', {
        splitConfig: { method: 'even', vehicleIds },
        category: 'maintenance',
        date: '2024-02-01T00:00:00.000Z',
        totalAmount: 30,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { data: { groupId: string; siblings: { id: string }[] } };
      return { groupId: body.data.groupId, legIds: body.data.siblings.map((leg) => leg.id) };
    }

    const legsOf = (groupId: string) =>
      server.query<{ vehicle_id: string }>(
        'select vehicle_id from expenses where group_id = ? order by vehicle_id',
        [groupId]
      );

    test(
      'two edits adding the same car at once leave one leg per car',
      async () => {
        const { groupId, legIds } = await split([cars[0] ?? '', cars[1] ?? '']);
        const body = { splitConfig: { method: 'even', vehicleIds: cars }, totalAmount: 30 };
        const statuses = await server.raceOn('expenses', legIds, [
          () => owner('PUT', `/api/v1/expenses/split/${groupId}`, body).then((r) => r.status),
          () => owner('PUT', `/api/v1/expenses/split/${groupId}`, body).then((r) => r.status),
        ]);
        expect(statuses).toEqual([200, 200]);
        expect((await legsOf(groupId)).map((leg) => leg.vehicle_id)).toEqual([...cars].sort());
      },
      TIMEOUT_MS
    );

    test(
      'an edit and a delete at once end as one of them ran first: no legs, or the edited legs and a refused delete',
      async () => {
        const { groupId, legIds } = await split([cars[0] ?? '', cars[1] ?? '']);
        const body = { splitConfig: { method: 'even', vehicleIds: cars }, totalAmount: 30 };
        const [deleted, edited] = await server.raceOn('expenses', legIds, [
          () => owner('DELETE', `/api/v1/expenses/split/${groupId}`).then((r) => r.status),
          () => owner('PUT', `/api/v1/expenses/split/${groupId}`, body).then((r) => r.status),
        ]);
        const legs = (await legsOf(groupId)).map((leg) => leg.vehicle_id);
        if (deleted === 200) {
          expect([200, 404, 409]).toContain(edited);
          expect(legs).toEqual([]);
        } else {
          expect([deleted, edited]).toEqual([409, 200]);
          expect(legs).toEqual([...cars].sort());
        }
      },
      TIMEOUT_MS
    );

    test(
      'a whole-split edit and a one-leg edit on the same car both land',
      async () => {
        const { groupId } = await split([cars[0] ?? '', cars[1] ?? '']);
        const [leg] = await server.query<{ id: string }>(
          'select id from expenses where group_id = ? and vehicle_id = ?',
          [groupId, cars[0] ?? '']
        );
        const body = { splitConfig: { method: 'even', vehicleIds: cars }, totalAmount: 30 };
        const statuses = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          [cars[0] ?? ''],
          [
            () =>
              owner('PUT', `/api/v1/expenses/${leg?.id}`, { mileage: 12345 }).then((r) => r.status),
            () => owner('PUT', `/api/v1/expenses/split/${groupId}`, body).then((r) => r.status),
          ],
          150
        );
        expect(statuses).toEqual([200, 200]);
        expect((await legsOf(groupId)).map((row) => row.vehicle_id)).toEqual([...cars].sort());
      },
      TIMEOUT_MS
    );

    test(
      'deleting a split while the currency changes: both finish',
      async () => {
        const pair: string[] = [];
        for (const id of ['z-split-car', 'a-split-car']) {
          await server.query(
            "insert into vehicles (id, user_id, make, model, year) values (?, 'split-owner', 'Split', 'Pair', 2021)",
            [id]
          );
          pair.push(id);
        }
        const { groupId } = await split(pair);
        const settle = (work: Promise<unknown>) =>
          work.then(
            () => 'saved',
            (error: unknown) => String(error)
          );
        const outcomes = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          ['z-split-car'],
          [
            () =>
              settle(
                updatePreferencesWithCurrency(appContext().asyncDb, 'split-owner', {
                  currencyUnit: 'JPY',
                })
              ),
            () =>
              owner('DELETE', `/api/v1/expenses/split/${groupId}`).then((r) => String(r.status)),
          ],
          150
        );
        expect(outcomes).toEqual(['saved', '200']);
        expect((await legsOf(groupId)).length).toBe(0);
      },
      TIMEOUT_MS
    );

    async function moreCars(models: string[]): Promise<string[]> {
      const ids: string[] = [];
      for (const model of models) {
        const res = await owner('POST', '/api/v1/vehicles', { make: 'Split', model, year: 2022 });
        ids.push(((await res.json()) as { data: { id: string } }).data.id);
      }
      return ids;
    }

    const edit = (groupId: string, vehicleIds: string[]) => () =>
      owner('PUT', `/api/v1/expenses/split/${groupId}`, {
        splitConfig: { method: 'even', vehicleIds },
        totalAmount: 30,
      }).then((r) => r.status);

    test(
      'edits queued behind a full replacement of the legs see the new legs and add a car once',
      async () => {
        const [a, b, c, d, e] = await moreCars(['RA', 'RB', 'RC', 'RD', 'RE']);
        const { groupId, legIds } = await split([a ?? '', b ?? '']);
        const replaced = [c ?? '', d ?? ''];
        const widened = [c ?? '', d ?? '', e ?? ''];
        const statuses = await server.raceOn(
          'expenses',
          legIds,
          [edit(groupId, replaced), edit(groupId, widened), edit(groupId, widened)],
          150,
          3
        );
        expect(statuses).toEqual([200, 200, 200]);
        expect((await legsOf(groupId)).map((leg) => leg.vehicle_id)).toEqual([...widened].sort());
      },
      TIMEOUT_MS
    );

    test(
      'a delete queued behind an edit that drops a leg with a receipt is refused, without a deadlock',
      async () => {
        const [a, b, c] = await moreCars(['PA', 'PB', 'PC']);
        const { groupId, legIds } = await split([a ?? '', b ?? '', c ?? '']);
        const [dropped] = await server.query<{ id: string }>(
          'select id from expenses where group_id = ? and vehicle_id = ?',
          [groupId, c ?? '']
        );
        await repos().photos.create({
          id: `receipt-${groupId}`,
          userId: 'split-owner',
          entityType: 'expense',
          entityId: dropped?.id ?? '',
          fileName: 'receipt.jpg',
          mimeType: 'image/jpeg',
          fileSize: 10,
        });
        const [edited, deleted] = await server.raceOn(
          'expenses',
          legIds,
          [
            edit(groupId, [a ?? '', b ?? '']),
            async () => {
              await server.untilBlocked(1);
              return owner('DELETE', `/api/v1/expenses/split/${groupId}`).then((r) => r.status);
            },
          ],
          0,
          2
        );
        expect(edited).toBe(200);
        expect(deleted).toBe(409);
        expect((await legsOf(groupId)).map((leg) => leg.vehicle_id)).toEqual(
          [a ?? '', b ?? ''].sort()
        );
        const [receipt] = await server.query<{ entity_id: string }>(
          'select entity_id from photos where id = ?',
          [`receipt-${groupId}`]
        );
        const kept = await server.query<{ id: string }>(
          'select id from expenses where group_id = ?',
          [groupId]
        );
        expect(kept.map((leg) => leg.id)).toContain(receipt?.entity_id ?? '');
      },
      TIMEOUT_MS
    );

    test(
      'a delete that finds a leg moved to another car under the group lock is refused and keeps every leg',
      async () => {
        const [a, b, c] = await moreCars(['MA', 'MB', 'MC']);
        const { groupId } = await split([a ?? '', b ?? '']);
        const [onB] = await server.query<{ id: string }>(
          'select id from expenses where group_id = ? and vehicle_id = ?',
          [groupId, b ?? '']
        );
        const [status] = await server.whileHolding(
          'update expenses set vehicle_id = ? where id = ?',
          [c ?? '', onB?.id ?? ''],
          [() => owner('DELETE', `/api/v1/expenses/split/${groupId}`).then((r) => r.status)]
        );
        expect(status).toBe(409);
        expect((await legsOf(groupId)).map((leg) => leg.vehicle_id)).toEqual(
          [a ?? '', c ?? ''].sort()
        );
      },
      TIMEOUT_MS
    );
  }
);
