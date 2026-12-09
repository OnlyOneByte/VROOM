import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { type Members, seedCar, seedMembers } from '../../../test-helpers/members';
import { setPushSenderForTest, settlePushDeliveries } from '../../push/push-service';
import { oneStatementBooking, reminderTriggerService } from '../trigger-service';

const CAR = 'parity-car';
const NOW = new Date('2025-06-20T12:00:00.000Z');
const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

interface Scenario {
  name: string;
  frequency: string;
  start: string;
  end?: string;
  category?: string;
  rerun?: boolean;
}

const SCENARIOS: Scenario[] = [
  { name: 'several missed periods', frequency: 'monthly', start: '2025-03-15T12:00:00.000Z' },
  { name: 'the catch-up limit', frequency: 'monthly', start: '2023-01-15T12:00:00.000Z' },
  {
    name: 'an end date after the last period',
    frequency: 'monthly',
    start: '2025-04-15T12:00:00.000Z',
    end: '2025-05-20T12:00:00.000Z',
  },
  {
    name: 'an end date inside the fast-forward',
    frequency: 'monthly',
    start: '2023-01-15T12:00:00.000Z',
    end: '2024-06-01T12:00:00.000Z',
  },
  {
    name: 'a financial category',
    frequency: 'yearly',
    start: '2024-06-01T12:00:00.000Z',
    category: 'financial',
  },
  {
    name: 'a second run on a stale read',
    frequency: 'monthly',
    start: '2025-05-15T12:00:00.000Z',
    rerun: true,
  },
];

let ctx: TestApp | undefined;

afterEach(async () => {
  await settlePushDeliveries();
  setPushSenderForTest(null);
  ctx?.close();
  ctx = undefined;
});

async function outcome(scenario: Scenario, oneStatement: boolean) {
  ctx = await createTestApp();
  const app = ctx;
  await seedCar(app, CAR);
  const m: Members = await seedMembers(app, CAR, 'parity');
  const names = new Map<string, string>([
    [app.user.id, 'owner'],
    [m.coOwner.id, 'co-owner'],
    [m.editor.id, 'editor'],
    [m.viewer.id, 'viewer'],
    [m.stranger.id, 'stranger'],
    [m.disabled.id, 'disabled'],
  ]);
  const who = (id: string) => names.get(id) ?? id;
  const pushes: string[] = [];
  for (const id of names.keys()) {
    await repos().pushSubscriptions.upsertByEndpoint(id, {
      endpoint: `ep-${id}`,
      p256dh: 'k',
      auth: 'a',
    });
  }
  setPushSenderForTest({
    async send(sub, payload) {
      pushes.push(`${who(sub.userId)}: ${payload.title} / ${payload.body}`);
      return { kind: 'ok' };
    },
  });
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       start_date, next_due_date, end_date, is_active, expense_category)
     VALUES ('parity-r', ?, 'Check-up', 'notification', 'automatic', ?, 'time', ?, ?, ?, TRUE, ?)`,
    [
      app.user.id,
      scenario.frequency,
      at(scenario.start),
      at(scenario.start),
      scenario.end ? at(scenario.end) : null,
      scenario.category ?? null,
    ]
  );
  await app.sql.run(
    "INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES ('parity-r', ?)",
    [CAR]
  );
  const spy = oneStatement ? null : spyOn(oneStatementBooking, 'applies').mockReturnValue(false);
  const booked = spyOn(repos().reminders, 'claimAndNotify');
  try {
    const run = () => reminderTriggerService.processOverdueReminders(app.user.id, 'UTC', NOW);
    const stale = await repos().reminders.findTriggerable(app.user.id, NOW);
    const first = await run();
    let second = null;
    if (scenario.rerun) {
      const read = spyOn(repos().reminders, 'findTriggerable').mockResolvedValue(stale);
      try {
        second = await run();
      } finally {
        read.mockRestore();
      }
    }
    await settlePushDeliveries();
    const summary = (result: typeof first) => ({
      notifications: result.notifications.map((n) => ({
        user: who(n.userId),
        due: n.dueDate?.toISOString() ?? null,
        odometer: n.dueOdometer,
        read: n.isRead,
      })),
      skipped: result.skipped,
      expenses: result.createdExpenses.length,
    });
    const rows = (await app.sql.all(
      'SELECT user_id, due_date FROM reminder_notifications WHERE reminder_id = ?',
      ['parity-r']
    )) as Array<{ user_id: string; due_date: number }>;
    const [reminder] = (await app.sql.all(
      'SELECT next_due_date, is_active, last_triggered_at FROM reminders WHERE id = ?',
      ['parity-r']
    )) as Array<{ next_due_date: number; is_active: unknown; last_triggered_at: number | null }>;
    return {
      oneStatementCalls: booked.mock.calls.length,
      first: summary(first),
      second: second && summary(second),
      stored: rows.map((r) => `${who(r.user_id)} ${Number(r.due_date)}`).sort(),
      reminder: {
        nextDue: Number(reminder?.next_due_date),
        active: Boolean(reminder?.is_active),
        triggeredAt:
          reminder?.last_triggered_at == null ? null : Number(reminder.last_triggered_at),
      },
      pushes: pushes.sort(),
    };
  } finally {
    booked.mockRestore();
    spy?.mockRestore();
  }
}

describe('booking date reminders in one statement', () => {
  for (const scenario of SCENARIOS) {
    test(
      `matches the transaction path for ${scenario.name}`,
      async () => {
        const fast = await outcome(scenario, true);
        ctx?.close();
        ctx = undefined;
        await settlePushDeliveries();
        const slow = await outcome(scenario, false);
        expect(slow.oneStatementCalls).toBe(0);
        expect(fast.oneStatementCalls).toBe(ACTIVE_DIALECT === 'pg' ? (scenario.rerun ? 2 : 1) : 0);
        expect({ ...fast, oneStatementCalls: 0 }).toEqual({ ...slow, oneStatementCalls: 0 });
        expect(fast.first.notifications.length).toBeGreaterThan(0);
        expect(fast.pushes.some((line) => line.startsWith('co-owner'))).toBe(true);
      },
      SETUP_TIMEOUT_MS
    );
  }
});
