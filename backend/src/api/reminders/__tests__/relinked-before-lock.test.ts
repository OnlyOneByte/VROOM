import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { shareRoleId } from '../../../permissions/grants';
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
const STORED_AT = '2025-06-01T12:00:00.000Z';
const STORED = Math.floor(new Date(STORED_AT).getTime() / 1000);
const MOVED_AT = '2025-06-10T12:00:00.000Z';

let ctx: TestApp | undefined;

afterEach(() => {
  ctx?.close();
  ctx = undefined;
});

interface Garage {
  app: TestApp;
  coOwner: Invitee;
  editor: Invitee;
}

async function garage(linked: readonly string[] = [CAR]): Promise<Garage> {
  ctx = await createTestApp();
  const app = ctx;
  await seedCar(app, CAR);
  await seedCar(app, VIEWED_CAR);
  const coOwner = await createInvitee(app, 'relinked-co-owner');
  await shareCar(app, CAR, coOwner, 'co_owner');
  await shareCar(app, VIEWED_CAR, coOwner, 'viewer');
  const editor = await createInvitee(app, 'relinked-editor');
  await shareCar(app, CAR, editor, 'editor');
  await shareCar(app, VIEWED_CAR, editor, 'viewer');
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, next_due_date, time_zone, updated_at)
     VALUES (?, ?, 'Service', 'notification', 'monthly', 1736942400, 1752580800, 'UTC', ?)`,
    [REMINDER, app.user.id, STORED]
  );
  for (const car of linked) {
    await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      REMINDER,
      car,
    ]);
  }
  return { app, coOwner, editor };
}

async function relinkTo(app: TestApp, cars: readonly string[]): Promise<void> {
  await app.sql.run('DELETE FROM reminder_vehicles WHERE reminder_id = ?', [REMINDER]);
  for (const car of cars) {
    await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      REMINDER,
      car,
    ]);
  }
  await app.sql.run('UPDATE reminders SET updated_at = ? WHERE id = ?', [
    Math.floor(new Date(MOVED_AT).getTime() / 1000),
    REMINDER,
  ]);
}

async function makeEditorOn(app: TestApp, member: Invitee, car: string): Promise<void> {
  await app.sql.run(
    "UPDATE vehicle_shares SET level = 'editor' WHERE vehicle_id = ? AND shared_with_id = ?",
    [car, member.id]
  );
  await app.sql.run('UPDATE role_assignments SET role_id = ? WHERE user_id = ? AND scope_id = ?', [
    shareRoleId('editor'),
    member.id,
    car,
  ]);
}

function afterTheCheck(change: () => Promise<void>): { mockRestore(): void } {
  const reminders = repos().reminders;
  const read = reminders.readForWrite.bind(reminders);
  return spyOn(reminders, 'readForWrite').mockImplementationOnce(async (request) => {
    const found = await read(request);
    await change();
    return found;
  });
}

async function stored(app: TestApp) {
  return {
    reminder: await app.sql.all('SELECT * FROM reminders WHERE id = ?', [REMINDER]),
    cars: await app.sql.all(
      'SELECT vehicle_id FROM reminder_vehicles WHERE reminder_id = ? ORDER BY vehicle_id',
      [REMINDER]
    ),
  };
}

interface Write {
  method: 'PUT' | 'POST' | 'DELETE';
  path: string;
  body?: object;
}

const WRITES: readonly Write[] = [
  { method: 'PUT', path: `/api/v1/reminders/${REMINDER}`, body: { name: 'Raced' } },
  { method: 'POST', path: `/api/v1/reminders/${REMINDER}/mark-serviced?timeZone=UTC` },
  { method: 'DELETE', path: `/api/v1/reminders/${REMINDER}` },
];

const VERSIONED_WRITES: readonly Write[] = [
  {
    method: 'PUT',
    path: `/api/v1/reminders/${REMINDER}`,
    body: { name: 'Raced', expectedUpdatedAt: STORED_AT },
  },
  { method: 'DELETE', path: `/api/v1/reminders/${REMINDER}?expectedUpdatedAt=${STORED_AT}` },
];

async function send(
  app: TestApp,
  cookie: string,
  write: Write
): Promise<{ status: number; body: unknown }> {
  const res = await app.app.request(write.path, {
    method: write.method,
    headers: {
      Cookie: cookie,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    },
    ...(write.body && { body: JSON.stringify(write.body) }),
  });
  return { status: res.status, body: await res.json() };
}

function expectReloadWithoutVersion(raced: { status: number; body: unknown }): void {
  expect(raced.status).toBe(409);
  expect(raced.body).toMatchObject({
    error: { code: 'REMINDER_CHANGED', details: { updatedAt: null } },
  });
  expect(JSON.stringify(raced.body)).not.toContain(MOVED_AT);
}

describe.if(ON_POSTGRES)(
  'a reminder whose cars change between the check and the locks is never written on the old scope',
  () => {
    for (const write of WRITES) {
      test(
        `a ${write.method} by a co-owner whose reminder moved to a car they only view answers as after the move`,
        async () => {
          const { app, coOwner } = await garage();
          const racing = afterTheCheck(() => relinkTo(app, [VIEWED_CAR]));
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
          const racing = afterTheCheck(() => relinkTo(app, [VIEWED_CAR]));
          const raced = await send(app, app.cookie, write);
          racing.mockRestore();
          expectReloadWithoutVersion(raced);
          const moved = await stored(app);
          expect(moved.cars).toEqual([{ vehicle_id: VIEWED_CAR }]);
          expect(moved.reminder).toMatchObject([{ name: 'Service' }]);
        },
        SETUP_TIMEOUT_MS
      );

      test(
        `a ${write.method} by the owner whose reminder lost one of its two cars stores nothing and asks for a reload without the new version`,
        async () => {
          const { app } = await garage([CAR, VIEWED_CAR]);
          const racing = afterTheCheck(() => relinkTo(app, [CAR]));
          const raced = await send(app, app.cookie, write);
          racing.mockRestore();
          expectReloadWithoutVersion(raced);
          const after = await stored(app);
          expect(after.cars).toEqual([{ vehicle_id: CAR }]);
          expect(after.reminder).toMatchObject([{ name: 'Service' }]);
        },
        SETUP_TIMEOUT_MS
      );
    }

    for (const write of VERSIONED_WRITES) {
      test(
        `a ${write.method} at the version read before the move asks for a reload without the new version and stores nothing`,
        async () => {
          const { app } = await garage();
          const racing = afterTheCheck(() => relinkTo(app, [VIEWED_CAR]));
          const raced = await send(app, app.cookie, write);
          racing.mockRestore();
          expectReloadWithoutVersion(raced);
          const moved = await stored(app);
          expect(moved.cars).toEqual([{ vehicle_id: VIEWED_CAR }]);
          expect(moved.reminder).toMatchObject([{ name: 'Service' }]);
        },
        SETUP_TIMEOUT_MS
      );
    }

    test(
      'a relink whose reminder moved onto one of its destination cars stores nothing and asks for a reload',
      async () => {
        const { app } = await garage();
        const racing = afterTheCheck(() => relinkTo(app, [VIEWED_CAR]));
        const raced = await send(app, app.cookie, {
          method: 'PUT',
          path: `/api/v1/reminders/${REMINDER}`,
          body: { name: 'Raced', vehicleIds: [CAR, VIEWED_CAR] },
        });
        racing.mockRestore();
        expectReloadWithoutVersion(raced);
        const moved = await stored(app);
        expect(moved.cars).toEqual([{ vehicle_id: VIEWED_CAR }]);
        expect(moved.reminder).toMatchObject([{ name: 'Service' }]);
      },
      SETUP_TIMEOUT_MS
    );

    test(
      'a relink to a car the editor could only view at the check, and may edit by the lock, stores nothing outside the locked cars',
      async () => {
        const { app, editor } = await garage();
        const relink: Write = {
          method: 'PUT',
          path: `/api/v1/reminders/${REMINDER}`,
          body: { vehicleIds: [CAR, VIEWED_CAR] },
        };
        const before = await stored(app);
        const racing = afterTheCheck(() => makeEditorOn(app, editor, VIEWED_CAR));
        const raced = await send(app, editor.cookie, relink);
        racing.mockRestore();
        expectReloadWithoutVersion(raced);
        expect(await stored(app)).toEqual(before);
        const retried = await send(app, editor.cookie, relink);
        expect(retried.status).toBe(200);
        expect((await stored(app)).cars).toEqual([{ vehicle_id: CAR }, { vehicle_id: VIEWED_CAR }]);
      },
      SETUP_TIMEOUT_MS
    );

    for (const write of WRITES) {
      test(
        `a ${write.method} by a co-owner whose account is disabled after the check is refused and stores nothing`,
        async () => {
          const { app, coOwner } = await garage();
          const before = await stored(app);
          const racing = afterTheCheck(async () => {
            await app.sql.run('UPDATE users SET disabled_at = ? WHERE id = ?', [
              Math.floor(Date.now() / 1000),
              coOwner.id,
            ]);
          });
          const raced = await send(app, coOwner.cookie, write);
          racing.mockRestore();
          expect([403, 404]).toContain(raced.status);
          expect(await stored(app)).toEqual(before);
        },
        SETUP_TIMEOUT_MS
      );
    }
  }
);
