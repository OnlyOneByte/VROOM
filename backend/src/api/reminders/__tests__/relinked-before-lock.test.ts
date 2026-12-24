import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';

const CAR = 'relinked-car';
const VIEWED_CAR = 'relinked-viewed-car';
const REMINDER = 'relinked-reminder';
const STORED = Math.floor(new Date('2025-06-01T12:00:00.000Z').getTime() / 1000);
const MOVED_AT = '2025-06-10T12:00:00.000Z';

let ctx: TestApp | undefined;

afterEach(() => {
  ctx?.close();
  ctx = undefined;
});

interface Garage {
  app: TestApp;
  coOwner: Invitee;
}

async function garage(): Promise<Garage> {
  ctx = await createTestApp();
  const app = ctx;
  await seedCar(app, CAR);
  await seedCar(app, VIEWED_CAR);
  const coOwner = await createInvitee(app, 'relinked-co-owner');
  await shareCar(app, CAR, coOwner, 'co_owner');
  await shareCar(app, VIEWED_CAR, coOwner, 'viewer');
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, next_due_date, time_zone, updated_at)
     VALUES (?, ?, 'Service', 'notification', 'monthly', 1736942400, 1752580800, 'UTC', ?)`,
    [REMINDER, app.user.id, STORED]
  );
  await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    REMINDER,
    CAR,
  ]);
  return { app, coOwner };
}

async function moveToViewedCar(app: TestApp): Promise<void> {
  await app.sql.run('DELETE FROM reminder_vehicles WHERE reminder_id = ?', [REMINDER]);
  await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    REMINDER,
    VIEWED_CAR,
  ]);
  await app.sql.run('UPDATE reminders SET updated_at = ? WHERE id = ?', [
    Math.floor(new Date(MOVED_AT).getTime() / 1000),
    REMINDER,
  ]);
}

function moveAfterTheCheck(app: TestApp): { mockRestore(): void } {
  const reminders = repos().reminders;
  const read = reminders.findByIdWithVehicles.bind(reminders);
  return spyOn(reminders, 'findByIdWithVehicles').mockImplementationOnce(async (id) => {
    const found = await read(id);
    await moveToViewedCar(app);
    return found;
  });
}

async function stored(app: TestApp) {
  return {
    reminder: await app.sql.all('SELECT * FROM reminders WHERE id = ?', [REMINDER]),
    cars: await app.sql.all('SELECT vehicle_id FROM reminder_vehicles WHERE reminder_id = ?', [
      REMINDER,
    ]),
  };
}

const WRITES = [
  { method: 'PUT', path: `/api/v1/reminders/${REMINDER}`, body: { name: 'Raced' } },
  { method: 'POST', path: `/api/v1/reminders/${REMINDER}/mark-serviced?timeZone=UTC` },
  { method: 'DELETE', path: `/api/v1/reminders/${REMINDER}` },
] as const;

async function send(
  app: TestApp,
  cookie: string,
  write: (typeof WRITES)[number]
): Promise<{ status: number; body: unknown }> {
  const res = await app.app.request(write.path, {
    method: write.method,
    headers: {
      Cookie: cookie,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    },
    ...('body' in write && { body: JSON.stringify(write.body) }),
  });
  return { status: res.status, body: await res.json() };
}

describe.if(ON_POSTGRES)(
  'a reminder moved to other cars between the check and the locks is never written on the old scope',
  () => {
    for (const write of WRITES) {
      test(
        `a ${write.method} by a co-owner whose reminder moved to a car they only view answers as after the move`,
        async () => {
          const { app, coOwner } = await garage();
          const racing = moveAfterTheCheck(app);
          const raced = await send(app, coOwner.cookie, write);
          racing.mockRestore();
          const moved = await stored(app);
          const afterwards = await send(app, coOwner.cookie, write);
          expect([403, 404]).toContain(raced.status);
          expect(raced).toEqual(afterwards);
          expect(JSON.stringify(raced.body)).not.toContain(MOVED_AT);
          expect(await stored(app)).toEqual(moved);
        },
        SETUP_TIMEOUT_MS
      );

      test(
        `a ${write.method} by the owner whose reminder moved to another car stores nothing and asks for a reload without the new version`,
        async () => {
          const { app } = await garage();
          const racing = moveAfterTheCheck(app);
          const raced = await send(app, app.cookie, write);
          racing.mockRestore();
          expect(raced.status).toBe(409);
          expect(raced.body).toMatchObject({
            error: { code: 'REMINDER_CHANGED', details: { updatedAt: null } },
          });
          expect(JSON.stringify(raced.body)).not.toContain(MOVED_AT);
          const moved = await stored(app);
          expect(moved.cars).toEqual([{ vehicle_id: VIEWED_CAR }]);
          expect(moved.reminder).toMatchObject([{ name: 'Service' }]);
        },
        SETUP_TIMEOUT_MS
      );
    }
  }
);
