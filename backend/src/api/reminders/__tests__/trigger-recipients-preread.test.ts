import { afterEach, describe, expect, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { overrideOn, seedCar, seedMembers, shareCar } from '../../../test-helpers/members';
import { memberRecipients, recipientsFromRows } from '../recipients';

const NOW = new Date('2025-06-20T12:00:00.000Z');
const due = Math.floor(new Date('2025-06-01T12:00:00.000Z').getTime() / 1000);

let ctx: TestApp | undefined;

afterEach(() => {
  ctx?.close();
  ctx = undefined;
});

async function reminder(app: TestApp, id: string, cars: string[], category: string | null) {
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       start_date, next_due_date, is_active, expense_category)
     VALUES (?, ?, ?, 'notification', 'automatic', 'monthly', 'time', ?, ?, TRUE, ?)`,
    [id, app.user.id, id, due, due, category]
  );
  for (const car of cars) {
    await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      id,
      car,
    ]);
  }
}

describe('recipients read with the triggerable reminders', () => {
  test(
    'match the per-reminder lookup for every reminder, across cars and members',
    async () => {
      ctx = await createTestApp();
      const app = ctx;
      await seedCar(app, 'car-a');
      await seedCar(app, 'car-b');
      const a = await seedMembers(app, 'car-a', 'pa');
      const b = await seedMembers(app, 'car-b', 'pb');
      await shareCar(app, 'car-b', a.viewer, 'editor');
      await overrideOn(app, 'car-b', b.editor, 'vehicle.reminder.read', 'deny');
      await app.sql.run('UPDATE users SET pending_approval_at = 1 WHERE id = ?', [b.viewer.id]);
      await reminder(app, 'r-a', ['car-a'], null);
      await reminder(app, 'r-b', ['car-b'], null);
      await reminder(app, 'r-both', ['car-a', 'car-b'], 'financial');
      await reminder(app, 'r-a-money', ['car-a'], 'financial');

      const { overdue, memberRows } = await repos().reminders.findTriggerable(app.user.id, NOW);
      expect(overdue.map(({ reminder }) => reminder.id).sort()).toEqual([
        'r-a',
        'r-a-money',
        'r-b',
        'r-both',
      ]);
      const cars = [...new Set(overdue.flatMap(({ vehicleIds }) => vehicleIds))];
      const recipientsOf = await recipientsFromRows(memberRows, cars);
      const preread = new Map<string, string[]>();
      const lookedUp = new Map<string, string[]>();
      for (const { reminder: row, vehicleIds } of overdue) {
        preread.set(row.id, recipientsOf(row, vehicleIds));
        lookedUp.set(row.id, await memberRecipients(appContext().asyncDb, row, vehicleIds));
      }
      expect(preread).toEqual(lookedUp);
      expect(preread.get('r-a')).toContain(a.coOwner.id);
      expect(preread.get('r-a')).not.toContain(b.coOwner.id);
      expect(preread.get('r-b')).toContain(a.viewer.id);
      expect(preread.get('r-b')).not.toContain(b.editor.id);
      expect(preread.get('r-b')).not.toContain(b.viewer.id);
      expect([...preread.values()].flat()).not.toContain(a.disabled.id);
      expect([...preread.values()].flat()).not.toContain(a.stranger.id);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'come back empty when nothing is overdue',
    async () => {
      ctx = await createTestApp();
      await seedCar(ctx, 'car-a');
      await seedMembers(ctx, 'car-a', 'pe');
      const { overdue, memberRows } = await repos().reminders.findTriggerable(ctx.user.id, NOW);
      expect(overdue).toEqual([]);
      expect(memberRows).toEqual([]);
    },
    SETUP_TIMEOUT_MS
  );
});
