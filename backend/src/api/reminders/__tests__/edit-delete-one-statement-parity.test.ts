import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { createTestApp, ON_POSTGRES, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { oneStatementReminderWrites } from '../one-statement-writes';
import { devFindByIdWithVehicles } from './reference/dev-reminder-reads';

const NOW = new Date('2025-06-20T12:00:00.000Z');
const CAR = 'parity-car';
const SECOND_CAR = 'parity-second-car';
const REMINDER = 'parity-reminder';
const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

type Race = 'hand-over' | 'currency-to-usd' | 'currency-to-kwd';

interface Scenario {
  name: string;
  method: 'PUT' | 'DELETE';
  body?: object;
  query?: string;
  as?: 'editor' | 'coOwner';
  race?: Race;
  status: number;
}

const STORED_VERSION = '2025-06-01T12:00:00.000Z';

const SCENARIOS: Scenario[] = [
  { name: 'a rename', method: 'PUT', body: { name: 'Renamed' }, status: 200 },
  {
    name: 'a schedule change',
    method: 'PUT',
    body: { frequency: 'yearly', startDate: '2025-07-01T12:00:00.000Z' },
    status: 200,
  },
  {
    name: 'a money edit at three decimals',
    method: 'PUT',
    body: { expenseAmount: 12.345 },
    status: 200,
  },
  { name: 'adding a car', method: 'PUT', body: { vehicleIds: [CAR, SECOND_CAR] }, status: 200 },
  { name: 'swapping the car', method: 'PUT', body: { vehicleIds: [SECOND_CAR] }, status: 200 },
  {
    name: 'a matching expected version',
    method: 'PUT',
    body: { name: 'Renamed', expectedUpdatedAt: STORED_VERSION },
    status: 200,
  },
  {
    name: 'a stale expected version',
    method: 'PUT',
    body: { name: 'Renamed', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' },
    status: 409,
  },
  {
    name: 'a shared-car editor',
    method: 'PUT',
    body: { name: 'By editor' },
    as: 'editor',
    status: 200,
  },
  {
    name: 'a car handed over mid-edit',
    method: 'PUT',
    body: { vehicleIds: [CAR, SECOND_CAR] },
    status: 409,
    race: 'hand-over',
  },
  {
    name: 'a currency change to another scale mid-edit',
    method: 'PUT',
    body: { expenseAmount: 12.345 },
    status: 400,
    race: 'currency-to-usd',
  },
  {
    name: 'a currency change at the same scale mid-edit',
    method: 'PUT',
    body: { expenseAmount: 12.345 },
    status: 200,
    race: 'currency-to-kwd',
  },
  { name: 'a delete with materialized expenses', method: 'DELETE', status: 200 },
  { name: 'a delete at the stored version', method: 'DELETE', query: STORED_VERSION, status: 200 },
  {
    name: 'a delete at a stale version',
    method: 'DELETE',
    query: '2020-01-01T00:00:00.000Z',
    status: 409,
  },
  { name: 'a delete by a shared-car editor', method: 'DELETE', as: 'editor', status: 403 },
  { name: 'a delete by a co-owner', method: 'DELETE', as: 'coOwner', status: 200 },
];

let ctx: TestApp | undefined;

afterEach(() => {
  setSystemTime();
  ctx?.close();
  ctx = undefined;
});

async function seed(app: TestApp): Promise<Record<'editor' | 'coOwner', string>> {
  await seedCar(app, CAR);
  await seedCar(app, SECOND_CAR);
  const editor = await createInvitee(app, 'parity-editor');
  await shareCar(app, CAR, editor, 'editor');
  const coOwner = await createInvitee(app, 'parity-co-owner');
  await shareCar(app, CAR, coOwner, 'co_owner');
  await app.sql.run(
    "INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'BHD') ON CONFLICT (user_id) DO UPDATE SET currency_unit = 'BHD'",
    [app.user.id]
  );
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, trigger_mode, start_date, next_due_date,
       time_zone, expense_category, expense_amount, updated_at)
     VALUES (?, ?, 'Service', 'expense', 'monthly', 'time', ?, ?, 'UTC', 'maintenance', 12000, ?)`,
    [
      REMINDER,
      app.user.id,
      at('2025-01-15T12:00:00.000Z'),
      at('2025-07-15T12:00:00.000Z'),
      at(STORED_VERSION),
    ]
  );
  await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    REMINDER,
    CAR,
  ]);
  for (const [id, updatedAt] of [
    ['parity-expense-past', '2025-02-15T12:00:00.000Z'],
    ['parity-expense-ahead', '2025-06-20T12:00:30.000Z'],
  ] as const) {
    await app.sql.run(
      `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, source_type, source_id, updated_at)
       VALUES (?, ?, ?, 'maintenance', ?, 12000, 'reminder', ?, ?)`,
      [id, CAR, app.user.id, at('2025-02-15T12:00:00.000Z'), REMINDER, at(updatedAt)]
    );
  }
  return { editor: editor.cookie, coOwner: coOwner.cookie };
}

async function race(app: TestApp, kind: Race | undefined): Promise<void> {
  if (kind === 'hand-over') {
    const other = await createInvitee(app, 'parity-new-owner');
    await app.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [other.id, SECOND_CAR]);
  } else if (kind) {
    const currency = kind === 'currency-to-usd' ? 'USD' : 'KWD';
    await app.sql.run('UPDATE user_preferences SET currency_unit = ? WHERE user_id = ?', [
      currency,
      app.user.id,
    ]);
  }
}

function raceBeforeWrites(app: TestApp, kind: Race | undefined): () => void {
  const repo = repos().reminders;
  let raced = false;
  const once = async () => {
    if (raced) return;
    raced = true;
    await race(app, kind);
  };
  const fast = repo.updateWithVehiclesIfCurrency.bind(repo);
  const reread = repo.findByIdWithVehicles.bind(repo);
  const fastSpy = spyOn(repo, 'updateWithVehiclesIfCurrency').mockImplementation(
    async (...args) => {
      await once();
      return fast(...args);
    }
  );
  const rereadSpy = spyOn(repo, 'findByIdWithVehicles').mockImplementation(async (...args) => {
    await once();
    return reread(...args);
  });
  return () => {
    fastSpy.mockRestore();
    rereadSpy.mockRestore();
  };
}

async function outcome(scenario: Scenario, oneStatement: boolean) {
  setSystemTime(NOW);
  ctx = await createTestApp({ id: 'parity-owner' });
  const app = ctx;
  const memberCookies = await seed(app);
  const path = `/api/v1/reminders/${REMINDER}${scenario.query ? `?expectedUpdatedAt=${scenario.query}` : ''}`;
  const forced = oneStatement
    ? null
    : spyOn(oneStatementReminderWrites, 'applies').mockReturnValue(false);
  const restoreRace = raceBeforeWrites(app, scenario.race);
  const slowEdit = spyOn(repos().preferences, 'writeAtScale');
  const slowDelete = spyOn(repos().reminders, 'deleteOwned');
  try {
    const res = await app.app.request(path, {
      method: scenario.method,
      headers: {
        Cookie: scenario.as ? memberCookies[scenario.as] : app.cookie,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      ...(scenario.body && { body: JSON.stringify(scenario.body) }),
    });
    const transactionPathRan = slowEdit.mock.calls.length + slowDelete.mock.calls.length > 0;
    return {
      transactionPathRan,
      status: res.status,
      body: await res.json(),
      reminder: await app.sql.all('SELECT * FROM reminders WHERE id = ?', [REMINDER]),
      cars: await app.sql.all(
        'SELECT vehicle_id FROM reminder_vehicles WHERE reminder_id = ? ORDER BY vehicle_id',
        [REMINDER]
      ),
      expenses: await app.sql.all(
        'SELECT id, source_type, source_id, updated_at FROM expenses ORDER BY id'
      ),
    };
  } finally {
    slowEdit.mockRestore();
    slowDelete.mockRestore();
    restoreRace();
    forced?.mockRestore();
  }
}

describe('reminder edits and deletes in one statement match the transaction path', () => {
  for (const scenario of SCENARIOS) {
    test(`${scenario.method}: ${scenario.name}`, async () => {
      const fast = await outcome(scenario, true);
      ctx?.close();
      ctx = undefined;
      const slow = await outcome(scenario, false);
      const { transactionPathRan: fastFellBack, ...fastResult } = fast;
      const { transactionPathRan: _slowRan, ...slowResult } = slow;
      expect(fastResult).toEqual(slowResult);
      expect(fast.status, JSON.stringify(fast.body)).toBe(scenario.status);
      const raced = scenario.race !== undefined;
      const reachedWrite = scenario.status === 200 || (raced && scenario.status === 409);
      expect(fastFellBack).toBe(reachedWrite && (!ON_POSTGRES || raced));
    });
  }

  test('a delete unlinks its expenses and stamps them after the newest one', async () => {
    const deleted = await outcome({ name: 'delete', method: 'DELETE', status: 200 }, true);
    const ahead = at('2025-06-20T12:00:30.000Z') + 1;
    expect(deleted.expenses.map((row) => ({ ...(row as object) }))).toEqual([
      { id: 'parity-expense-ahead', source_type: null, source_id: null, updated_at: ahead },
      { id: 'parity-expense-past', source_type: null, source_id: null, updated_at: ahead },
    ]);
    expect(deleted.reminder).toEqual([]);
  });

  test('one read of a reminder and its cars matches the two reads on dev', async () => {
    ctx = await createTestApp({ id: 'parity-owner' });
    await seed(ctx);
    await ctx.sql.run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, start_date) VALUES ('parity-no-car', ?, 'Plain', 'notification', 'monthly', 1736942400)",
      [ctx.user.id]
    );
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      REMINDER,
      SECOND_CAR,
    ]);
    for (const id of [REMINDER, 'parity-no-car', 'parity-missing']) {
      expect(await repos().reminders.findByIdWithVehicles(id)).toEqual(
        await devFindByIdWithVehicles(id)
      );
    }
  });
});
