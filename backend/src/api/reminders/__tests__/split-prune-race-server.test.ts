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
  }
);
