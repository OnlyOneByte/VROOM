import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import {
  type PushPayload,
  type PushResult,
  type PushSender,
  setPushSenderForTest,
  settlePushDeliveries,
} from '../../push/push-service';
import { addOdometerReading, seedMileageReminder } from './_helpers';

let ctx: TestApp;
const pushLimits = CONFIG.validation.push as { sendTimeoutMs: number };
const timeoutWas = pushLimits.sendTimeoutMs;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

afterEach(async () => {
  await settlePushDeliveries();
  pushLimits.sendTimeoutMs = timeoutWas;
  setPushSenderForTest(null);
  ctx.close();
});

function recordingSender(opts: { throwOnSend?: boolean } = {}): PushSender & {
  payloads: PushPayload[];
} {
  const payloads: PushPayload[] = [];
  return {
    payloads,
    async send(_sub, payload): Promise<PushResult> {
      payloads.push(payload);
      if (opts.throwOnSend) throw new Error('boom (transport blew up)');
      return { kind: 'ok' };
    },
  };
}

async function subscribe(endpoint = 'ep-hook'): Promise<void> {
  await repos().pushSubscriptions.upsertByEndpoint(ctx.user.id, {
    endpoint,
    p256dh: 'k',
    auth: 'a',
  });
}

async function trigger(): Promise<DataEnvelope<{ notifications: unknown[] }>> {
  const res = await ctx.authed('POST', '/api/v1/reminders/trigger');
  expect(res.status).toBe(200);
  return json<DataEnvelope<{ notifications: unknown[] }>>(res);
}

async function seedTimeReminder(
  reminderId: string,
  vehicleId: string,
  name: string
): Promise<void> {
  const past = Math.floor(new Date('2024-01-01T00:00:00.000Z').getTime() / 1000);
  await ctx.sql.run(
    `INSERT INTO reminders
       (id, user_id, name, type, action_mode, frequency, trigger_mode,
        start_date, next_due_date, is_active)
     VALUES (?, ?, ?, 'notification', 'automatic', 'monthly', 'time', ?, ?, TRUE)`,
    [reminderId, ctx.user.id, name, past, past]
  );
  await ctx.sql.run(`INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)`, [
    reminderId,
    vehicleId,
  ]);
}

describe('trigger push hook', () => {
  test('a time-axis notification fires notifyUser with the reminder-derived payload', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await subscribe();
    await seedTimeReminder('rp-time', vehicleId, 'Registration renewal');
    const sender = recordingSender();
    setPushSenderForTest(sender);

    await trigger();
    await settlePushDeliveries();

    expect(sender.payloads).toHaveLength(1);
    const p = sender.payloads[0];
    const missed = CONFIG.validation.reminder.maxCatchUpOccurrences;
    expect(p?.title).toBe('Registration renewal due');
    expect(p?.body).toBe(
      `This reminder is now due. It came due ${missed} times since it last fired.`
    );
    expect(p?.tag).toBe('rp-time');
    expect(p?.url).toBe('/reminders');
  });

  test('a mileage-axis notification fires notifyUser with a mileage-worded body', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Subaru', model: 'Outback', year: 2020 });
    await addOdometerReading(ctx, vehicleId, 60200);
    await subscribe();
    await seedMileageReminder(ctx, 'rp-mi', vehicleId, 60000);
    const sender = recordingSender();
    setPushSenderForTest(sender);

    await trigger();
    await settlePushDeliveries();

    expect(sender.payloads).toHaveLength(1);
    const p = sender.payloads[0];
    expect(p?.title).toBe('Oil change due');
    expect(p?.body).toBe('Due at 60000 mi');
    expect(p?.dueOdometer).toBe(60000);
    expect(p?.distanceLabel).toBe('mi');
    expect(p?.tag).toBe('rp-mi');
    expect(p?.url).toBe('/reminders');
  });

  test('a mileage-axis notification for a kilometre vehicle says km', async () => {
    const vehicleId = await seedVehicle(ctx, {
      make: 'Skoda',
      model: 'Octavia',
      year: 2020,
      extra: {
        unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' },
      },
    });
    await addOdometerReading(ctx, vehicleId, 150200);
    await subscribe();
    await seedMileageReminder(ctx, 'rp-km', vehicleId, 150000);
    const sender = recordingSender();
    setPushSenderForTest(sender);

    await trigger();
    await settlePushDeliveries();

    expect(sender.payloads).toHaveLength(1);
    expect(sender.payloads[0]?.body).toBe('Due at 150000 km');
    expect(sender.payloads[0]?.distanceLabel).toBe('km');
  });

  test('a throwing push sender does not fail the trigger or lose the notification', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Subaru', model: 'Outback', year: 2020 });
    await addOdometerReading(ctx, vehicleId, 60200);
    await subscribe();
    await seedMileageReminder(ctx, 'rp-boom', vehicleId, 60000);
    setPushSenderForTest(recordingSender({ throwOnSend: true }));

    const body = await trigger();
    await settlePushDeliveries();
    expect(body.data.notifications.length).toBeGreaterThanOrEqual(1);

    const rows = (await ctx.sql.all('SELECT id FROM reminder_notifications WHERE reminder_id = ?', [
      'rp-boom',
    ])) as Array<{ id: string }>;
    expect(rows.length).toBe(1);
  });

  test('a push service that never answers does not hold the trigger or a reading save', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Subaru', model: 'Outback', year: 2020 });
    await subscribe();
    await seedTimeReminder('rp-stall', vehicleId, 'Registration renewal');
    await seedMileageReminder(ctx, 'rp-stall-mi', vehicleId, 60000);
    const stalled: PushPayload[] = [];
    const answers: Array<() => void> = [];
    pushLimits.sendTimeoutMs = 10_000;
    setPushSenderForTest({
      send: (_sub, payload) => {
        stalled.push(payload);
        return new Promise<PushResult>((resolve) => answers.push(() => resolve({ kind: 'ok' })));
      },
    });

    const started = performance.now();
    const body = await trigger();
    await addOdometerReading(ctx, vehicleId, 60200);
    const elapsed = performance.now() - started;

    let settled = false;
    const delivered = settlePushDeliveries().then(() => {
      settled = true;
    });
    while (!settled) {
      for (const answer of answers.splice(0)) answer();
      await Bun.sleep(1);
    }
    await delivered;

    expect(body.data.notifications.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(2_000);
    expect(new Set(stalled.map((p) => p.tag))).toEqual(new Set(['rp-stall', 'rp-stall-mi']));
  });

  test('nothing due means no push is sent', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Subaru', model: 'Outback', year: 2020 });
    await addOdometerReading(ctx, vehicleId, 34000);
    await subscribe();
    await seedMileageReminder(ctx, 'rp-none', vehicleId, 60000);
    const sender = recordingSender();
    setPushSenderForTest(sender);

    await trigger();
    await settlePushDeliveries();

    expect(sender.payloads).toHaveLength(0);
  });
});
