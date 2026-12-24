import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;
const USER = 'prune-owner';
const REMINDER = 'prune-reminder';

const even = { method: 'even', vehicleIds: ['car-a', 'car-b', 'car-c'] };
const absolute = {
  method: 'absolute',
  allocations: [
    { vehicleId: 'car-a', amount: 100 },
    { vehicleId: 'car-b', amount: 200 },
    { vehicleId: 'car-c', amount: 300 },
  ],
};

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a split prune that overlaps a reminder edit on a pooled Postgres server',
  () => {
    let server: ServerApp;

    beforeAll(async () => {
      server = await openServerApp();
      await server.signIn(USER);
      await server.query(
        "insert into reminders (id, user_id, name, type, frequency, start_date, expense_split_config) values (?, ?, 'Split', 'expense', 'monthly', ?, ?::jsonb)",
        [REMINDER, USER, Date.now(), JSON.stringify(even)]
      );
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'prunes the edited split instead of writing back the one it read first',
      async () => {
        const [pruned] = await server.whileHolding(
          'update reminders set expense_split_config = ?::jsonb where id = ?',
          [JSON.stringify(absolute), REMINDER],
          [() => repos().reminders.pruneSplitConfigsForDeletedVehicle(USER, 'car-c')]
        );
        expect(pruned).toBe(1);
        const [row] = await server.query<{ config: string; amount: unknown }>(
          "select expense_split_config #>> '{}' as config, expense_amount as amount from reminders where id = ?",
          [REMINDER]
        );
        expect(JSON.parse(row?.config ?? '{}').method).toBe('absolute');
        expect(Number(row?.amount)).toBe(300);
      },
      TIMEOUT_MS
    );

    test(
      'a car delete keeps a split edit committed while its cleanup waits',
      async () => {
        const owner = await server.signIn('prune-route-owner');
        const cars: string[] = [];
        for (const model of ['A', 'B', 'C']) {
          const res = await owner('POST', '/api/v1/vehicles', { make: 'Prune', model, year: 2021 });
          cars.push(((await res.json()) as { data: { id: string } }).data.id);
        }
        const [a, b, c] = cars as [string, string, string];
        const reminder = 'prune-route-reminder';
        await server.query(
          "insert into reminders (id, user_id, name, type, frequency, start_date, expense_split_config) values (?, 'prune-route-owner', 'Split', 'expense', 'monthly', ?, ?::jsonb)",
          [reminder, Date.now(), JSON.stringify({ method: 'even', vehicleIds: cars })]
        );
        const edited = {
          method: 'absolute',
          allocations: [
            { vehicleId: a, amount: 100 },
            { vehicleId: b, amount: 200 },
            { vehicleId: c, amount: 300 },
          ],
        };
        const [status] = await server.whileHolding(
          'update reminders set expense_split_config = ?::jsonb where id = ?',
          [JSON.stringify(edited), reminder],
          [() => owner('DELETE', `/api/v1/vehicles/${c}`).then((r) => r.status)]
        );
        expect(status).toBe(200);
        const [row] = await server.query<{ config: string; amount: unknown }>(
          "select expense_split_config #>> '{}' as config, expense_amount as amount from reminders where id = ?",
          [reminder]
        );
        const saved = JSON.parse(row?.config ?? '{}') as typeof edited;
        expect(saved.method).toBe('absolute');
        expect(saved.allocations).toEqual([
          { vehicleId: a, amount: 100 },
          { vehicleId: b, amount: 200 },
        ]);
        expect(Number(row?.amount)).toBe(300);
      },
      TIMEOUT_MS
    );
  }
);
