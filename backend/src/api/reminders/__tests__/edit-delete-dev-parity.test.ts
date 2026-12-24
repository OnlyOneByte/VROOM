import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { errorHandler, optionalAuth } from '../../../middleware';
import { QUEUED_FOR_HEADER } from '../../../middleware/auth';
import { DEFERRED_SESSION_ROUTES, routeGuard } from '../../../permissions/route-guard';
import { createTestApp, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { devReminderRoutes } from './reference/dev-reminder-routes';

const NOW = new Date('2025-06-20T12:00:00.000Z');
const CAR = 'dev-parity-car';
const SECOND_CAR = 'dev-parity-second-car';
const REMINDER = 'dev-parity-reminder';
const FINANCIAL = 'dev-parity-financial';
const STORED_VERSION = '2025-06-01T12:00:00.000Z';
const STALE_VERSION = '2020-01-01T00:00:00.000Z';
const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

type Who = 'owner' | 'editor' | 'coOwner' | 'viewer';

interface Step {
  method: 'PUT' | 'DELETE' | 'GET';
  path: string;
  body?: object;
  as?: Who;
  queuedFor?: Who | 'stranger';
  editLandsAfterRead?: true;
}

interface Scenario {
  name: string;
  steps: Step[];
}

const reminderPath = (id = REMINDER, query = '') => `/api/v1/reminders/${id}${query}`;

const SCENARIOS: Scenario[] = [
  { name: 'a rename', steps: [{ method: 'PUT', path: reminderPath(), body: { name: 'Renamed' } }] },
  {
    name: 'a relink to another car',
    steps: [{ method: 'PUT', path: reminderPath(), body: { vehicleIds: [SECOND_CAR] } }],
  },
  {
    name: 'adding a car',
    steps: [{ method: 'PUT', path: reminderPath(), body: { vehicleIds: [CAR, SECOND_CAR] } }],
  },
  {
    name: 'a switch to mileage without a service odometer',
    steps: [
      {
        method: 'PUT',
        path: reminderPath(),
        body: { triggerMode: 'mileage', intervalMileage: 5000 },
      },
    ],
  },
  {
    name: 'a money edit',
    steps: [{ method: 'PUT', path: reminderPath(), body: { expenseAmount: 12.345 } }],
  },
  {
    name: 'a matching version',
    steps: [
      {
        method: 'PUT',
        path: reminderPath(),
        body: { name: 'Renamed', expectedUpdatedAt: STORED_VERSION },
      },
    ],
  },
  {
    name: 'a stale version',
    steps: [
      {
        method: 'PUT',
        path: reminderPath(),
        body: { name: 'Renamed', expectedUpdatedAt: STALE_VERSION },
      },
    ],
  },
  {
    name: 'a shared-car editor',
    steps: [{ method: 'PUT', path: reminderPath(), body: { name: 'By editor' }, as: 'editor' }],
  },
  {
    name: 'a viewer editing a financial reminder',
    steps: [{ method: 'PUT', path: reminderPath(FINANCIAL), body: { name: 'No' }, as: 'viewer' }],
  },
  {
    name: 'a queued edit replayed for the signed-in account',
    steps: [{ method: 'PUT', path: reminderPath(), body: { name: 'Queued' }, queuedFor: 'owner' }],
  },
  {
    name: 'a queued edit replayed for another account',
    steps: [
      { method: 'PUT', path: reminderPath(), body: { name: 'Queued' }, queuedFor: 'stranger' },
    ],
  },
  {
    name: 'a queued edit replayed after a newer edit',
    steps: [
      { method: 'PUT', path: reminderPath(), body: { name: 'First' } },
      {
        method: 'PUT',
        path: reminderPath(),
        body: { name: 'Queued', expectedUpdatedAt: STORED_VERSION },
        queuedFor: 'owner',
      },
    ],
  },
  { name: 'a delete', steps: [{ method: 'DELETE', path: reminderPath() }] },
  {
    name: 'a delete at the stored version',
    steps: [
      { method: 'DELETE', path: reminderPath(REMINDER, `?expectedUpdatedAt=${STORED_VERSION}`) },
    ],
  },
  {
    name: 'a delete at a stale version',
    steps: [
      { method: 'DELETE', path: reminderPath(REMINDER, `?expectedUpdatedAt=${STALE_VERSION}`) },
    ],
  },
  {
    name: 'a delete by an editor',
    steps: [{ method: 'DELETE', path: reminderPath(), as: 'editor' }],
  },
  {
    name: 'a delete by a co-owner',
    steps: [{ method: 'DELETE', path: reminderPath(), as: 'coOwner' }],
  },
  {
    name: 'a queued delete replayed after the delete went through',
    steps: [
      { method: 'DELETE', path: reminderPath(), queuedFor: 'owner' },
      { method: 'DELETE', path: reminderPath(), queuedFor: 'owner' },
    ],
  },
  {
    name: 'a queued delete replayed for another account',
    steps: [{ method: 'DELETE', path: reminderPath(), queuedFor: 'stranger' }],
  },
  {
    name: 'a queued edit whose version goes stale after the reminder was read',
    steps: [
      {
        method: 'PUT',
        path: reminderPath(),
        body: { name: 'Queued', expectedUpdatedAt: STORED_VERSION },
        queuedFor: 'owner',
        editLandsAfterRead: true,
      },
    ],
  },
  {
    name: 'a queued delete whose version goes stale after the reminder was read',
    steps: [
      {
        method: 'DELETE',
        path: reminderPath(REMINDER, `?expectedUpdatedAt=${STORED_VERSION}`),
        queuedFor: 'owner',
        editLandsAfterRead: true,
      },
    ],
  },
];

const STATUSES: Record<string, number[]> = {
  'a rename': [200],
  'a relink to another car': [200],
  'adding a car': [200],
  'a switch to mileage without a service odometer': [200],
  'a money edit': [200],
  'a matching version': [200],
  'a stale version': [409],
  'a shared-car editor': [200],
  'a viewer editing a financial reminder': [403],
  'a queued edit replayed for the signed-in account': [200],
  'a queued edit replayed for another account': [412],
  'a queued edit replayed after a newer edit': [200, 409],
  'a delete': [200],
  'a delete at the stored version': [200],
  'a delete at a stale version': [409],
  'a delete by an editor': [403],
  'a delete by a co-owner': [200],
  'a queued delete replayed after the delete went through': [200, 404],
  'a queued delete replayed for another account': [412],
  'a queued edit whose version goes stale after the reminder was read': [409],
  'a queued delete whose version goes stale after the reminder was read': [409],
};

const WINNING_VERSION = '2025-06-10T12:00:00.000Z';

async function landWinningEdit(app: TestApp): Promise<void> {
  await app.sql.run("UPDATE reminders SET name = 'Winner', updated_at = ? WHERE id = ?", [
    at(WINNING_VERSION),
    REMINDER,
  ]);
}

function editAfterTheRead(
  app: TestApp,
  target: 'dev' | 'pr',
  method: Step['method']
): { mockRestore(): void } {
  const reminders = repos().reminders;
  if (target === 'pr') {
    const read = reminders.findByIdWithVehicles.bind(reminders);
    return spyOn(reminders, 'findByIdWithVehicles').mockImplementationOnce(async (id) => {
      const found = await read(id);
      await landWinningEdit(app);
      return found;
    });
  }
  if (method === 'PUT') {
    const preferences = repos().preferences;
    const write = preferences.writeAtScale.bind(preferences);
    return spyOn(preferences, 'writeAtScale').mockImplementationOnce(async (...args) => {
      await landWinningEdit(app);
      return write(...args);
    });
  }
  const remove = reminders.deleteOwned.bind(reminders);
  return spyOn(reminders, 'deleteOwned').mockImplementationOnce(async (...args) => {
    await landWinningEdit(app);
    return remove(...args);
  });
}

let ctx: TestApp | undefined;

afterEach(() => {
  setSystemTime();
  ctx?.close();
  ctx = undefined;
});

interface Server {
  request(path: string, init?: RequestInit): Response | Promise<Response>;
}

function devApp(): Server {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/api/*', optionalAuth);
  app.use('/api/*', routeGuard);
  app.route('/api/v1/reminders', devReminderRoutes);
  return {
    async request(path, init) {
      const sessionFirst = spyOn(DEFERRED_SESSION_ROUTES as Set<string>, 'has').mockReturnValue(
        false
      );
      try {
        return await app.request(path, init);
      } finally {
        sessionFirst.mockRestore();
      }
    },
  };
}

async function seed(app: TestApp): Promise<Record<Who, { id: string; cookie: string }>> {
  await seedCar(app, CAR);
  await seedCar(app, SECOND_CAR);
  const editor = await createInvitee(app, 'dev-parity-editor');
  await shareCar(app, CAR, editor, 'editor');
  const coOwner = await createInvitee(app, 'dev-parity-co-owner');
  await shareCar(app, CAR, coOwner, 'co_owner');
  const viewer = await createInvitee(app, 'dev-parity-viewer');
  await shareCar(app, CAR, viewer, 'viewer');
  await app.sql.run(
    "INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'BHD') ON CONFLICT (user_id) DO UPDATE SET currency_unit = 'BHD'",
    [app.user.id]
  );
  for (const [id, category] of [
    [REMINDER, 'maintenance'],
    [FINANCIAL, 'financial'],
  ] as const) {
    await app.sql.run(
      `INSERT INTO reminders (id, user_id, name, type, frequency, trigger_mode, start_date, next_due_date,
         time_zone, expense_category, expense_amount, updated_at)
       VALUES (?, ?, 'Service', 'expense', 'monthly', 'time', ?, ?, 'UTC', ?, 12000, ?)`,
      [
        id,
        app.user.id,
        at('2025-01-15T12:00:00.000Z'),
        at('2025-07-15T12:00:00.000Z'),
        category,
        at(STORED_VERSION),
      ]
    );
    await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      id,
      CAR,
    ]);
  }
  await app.sql.run(
    'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES (?, ?, ?, 36500, ?)',
    ['dev-parity-odometer', CAR, app.user.id, at('2025-06-01T12:00:00.000Z')]
  );
  for (const [id, updatedAt] of [
    ['dev-parity-expense-past', '2025-02-15T12:00:00.000Z'],
    ['dev-parity-expense-ahead', '2025-06-20T12:00:30.000Z'],
  ] as const) {
    await app.sql.run(
      `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, source_type, source_id, updated_at)
       VALUES (?, ?, ?, 'maintenance', ?, 12000, 'reminder', ?, ?)`,
      [id, CAR, app.user.id, at('2025-02-15T12:00:00.000Z'), REMINDER, at(updatedAt)]
    );
  }
  return {
    owner: { id: app.user.id, cookie: app.cookie },
    editor,
    coOwner,
    viewer,
  };
}

async function outcome(scenario: Scenario, target: 'dev' | 'pr') {
  setSystemTime(NOW);
  ctx = await createTestApp({ id: 'dev-parity-owner' });
  const app = ctx;
  const people = await seed(app);
  const server: Server = target === 'dev' ? devApp() : app.app;
  const responses: unknown[] = [];
  for (const step of scenario.steps) {
    const queuedFor =
      step.queuedFor === 'stranger' ? 'someone-else' : step.queuedFor && people[step.queuedFor].id;
    const racing = step.editLandsAfterRead && editAfterTheRead(app, target, step.method);
    const res = await server.request(step.path, {
      method: step.method,
      headers: {
        Cookie: people[step.as ?? 'owner'].cookie,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        ...(queuedFor && { [QUEUED_FOR_HEADER]: queuedFor }),
      },
      ...(step.body && { body: JSON.stringify(step.body) }),
    });
    if (racing) racing.mockRestore();
    const text = Object.entries(people).reduce(
      (shown, [who, person]) => shown.replaceAll(person.id, who),
      await res.text()
    );
    responses.push({ status: res.status, body: JSON.parse(text) });
  }
  return {
    responses,
    reminders: await app.sql.all('SELECT * FROM reminders ORDER BY id'),
    cars: await app.sql.all('SELECT * FROM reminder_vehicles ORDER BY reminder_id, vehicle_id'),
    expenses: await app.sql.all(
      'SELECT id, source_type, source_id, updated_at FROM expenses ORDER BY id'
    ),
  };
}

describe('reminder edits and deletes answer and store exactly what dev does', () => {
  for (const scenario of SCENARIOS) {
    test(scenario.name, async () => {
      const dev = await outcome(scenario, 'dev');
      ctx?.close();
      ctx = undefined;
      const pr = await outcome(scenario, 'pr');
      expect(pr).toEqual(dev);
      expect(pr.responses.map((r) => (r as { status: number }).status)).toEqual(
        STATUSES[scenario.name] ?? []
      );
    });
  }

  test('the notification feed answers exactly the envelope dev does, with no extra fields', async () => {
    const feedOf = async (target: 'dev' | 'pr') => {
      setSystemTime(NOW);
      ctx = await createTestApp({ id: 'dev-parity-owner' });
      const people = await seed(ctx);
      for (const [id, isRead, createdAt] of [
        ['dev-parity-n1', false, 4000],
        ['dev-parity-n2', true, 5000],
        ['dev-parity-n3', false, 6000],
      ] as const) {
        await ctx.sql.run(
          `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            id,
            id === 'dev-parity-n3' ? FINANCIAL : REMINDER,
            people.viewer.id,
            1752580800 + createdAt,
            isRead,
            createdAt,
          ]
        );
      }
      const server: Server = target === 'dev' ? devApp() : ctx.app;
      const bodies = [];
      for (const query of ['', '?unreadOnly=true']) {
        const res = await server.request(`/api/v1/reminders/notifications${query}`, {
          headers: { Cookie: people.viewer.cookie, 'Sec-Fetch-Site': 'same-origin' },
        });
        const text = (await res.text()).replaceAll(people.viewer.id, 'viewer');
        bodies.push({ status: res.status, body: JSON.parse(text) });
      }
      ctx.close();
      ctx = undefined;
      return bodies;
    };
    const dev = await feedOf('dev');
    const pr = await feedOf('pr');
    expect(pr).toEqual(dev);
    for (const { status, body } of pr) {
      expect(status).toBe(200);
      expect(Object.keys(body as object).sort()).toEqual(['data', 'success']);
    }
  });

  test('mark-serviced with a repeated timeZone answers the validation error before the lookup, as on dev', async () => {
    const answersOf = async (target: 'dev' | 'pr') => {
      setSystemTime(NOW);
      ctx = await createTestApp({ id: 'dev-parity-owner' });
      const people = await seed(ctx);
      const server: Server = target === 'dev' ? devApp() : ctx.app;
      const seen = [];
      for (const id of ['missing', REMINDER]) {
        const res = await server.request(
          `/api/v1/reminders/${id}/mark-serviced?timeZone=UTC&timeZone=UTC`,
          {
            method: 'POST',
            headers: { Cookie: people.owner.cookie, 'Sec-Fetch-Site': 'same-origin' },
          }
        );
        seen.push({ status: res.status, body: await res.json() });
      }
      const stored = await ctx.sql.all('SELECT * FROM reminders ORDER BY id');
      ctx.close();
      ctx = undefined;
      return { seen, stored };
    };
    const dev = await answersOf('dev');
    const pr = await answersOf('pr');
    expect(pr).toEqual(dev);
    expect(pr.seen.map((step) => step.status)).toEqual([400, 400]);
  });

  test('mark-serviced spends and checks the trigger quota before the lookup, as on dev', async () => {
    const quotaOf = async (target: 'dev' | 'pr') => {
      setSystemTime(NOW);
      ctx = await createTestApp({ id: 'dev-parity-owner' });
      const people = await seed(ctx);
      const server: Server = target === 'dev' ? devApp() : ctx.app;
      const send = (id: string, queuedFor?: string) =>
        server.request(`/api/v1/reminders/${id}/mark-serviced?timeZone=UTC`, {
          method: 'POST',
          headers: {
            Cookie: people.owner.cookie,
            'Sec-Fetch-Site': 'same-origin',
            ...(queuedFor && { [QUEUED_FOR_HEADER]: queuedFor }),
          },
        });
      const steps: Array<() => Response | Promise<Response>> = [
        ...Array.from({ length: CONFIG.rateLimit.trigger.limit - 1 }, () => () => send('missing')),
        () => send(REMINDER, 'someone-else'),
        () => send(REMINDER),
        () => send(REMINDER),
        () => send('missing'),
        () => send(FINANCIAL),
      ];
      const seen = [];
      for (const step of steps) {
        const res = await step();
        seen.push({
          status: res.status,
          body: await res.json(),
          retry: res.headers.get('Retry-After'),
        });
      }
      ctx.close();
      ctx = undefined;
      return seen;
    };
    const dev = await quotaOf('dev');
    const pr = await quotaOf('pr');
    expect(pr).toEqual(dev);
    expect(pr.map((step) => step.status)).toEqual([
      ...Array.from({ length: CONFIG.rateLimit.trigger.limit - 1 }, () => 404),
      412,
      200,
      429,
      429,
      429,
    ]);
  });
});
