import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { CONFIG } from '../../../config';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

const sharing = CONFIG.sharing as { invitesPerHour: number; openInvitesPerVehicle: number };
const openCapWas = sharing.openInvitesPerVehicle;

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => {
  sharing.openInvitesPerVehicle = openCapWas;
  ctx.close();
});

const invite = (vehicleId: string, email: string) =>
  ctx.authed('POST', '/api/v1/shares', { vehicleId, email, level: 'viewer' });

async function errorOf(res: Response): Promise<string> {
  return (await json<{ error: { message: string } }>(res)).error.message;
}

describe('invitations per hour', () => {
  test('the next invitation after the hourly limit is refused, and another person is unaffected', async () => {
    const cars = await Promise.all(
      [0, 1, 2].map((n) => seedVehicle(ctx, { make: 'Honda', model: `Civic ${n}`, year: 2021 }))
    );
    for (let n = 0; n < sharing.invitesPerHour; n++) {
      const res = await invite(cars[n % cars.length], `person-${n}@example.com`);
      expect(res.status, `invitation ${n + 1}`).toBe(201);
    }

    const over = await invite(cars[0], 'one-more@example.com');
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await errorOf(over)).toBe(
      'You have sent a lot of invitations in the last hour. Try again later.'
    );

    const other = await createInvitee(ctx, 'limits-other');
    const theirCar = await other.request('POST', '/api/v1/vehicles', {
      make: 'Mazda',
      model: '3',
      year: 2022,
    });
    const carId = (await json<DataEnvelope<{ id: string }>>(theirCar)).data.id;
    const theirs = await other.request('POST', '/api/v1/shares', {
      vehicleId: carId,
      email: 'friend@example.com',
      level: 'viewer',
    });
    expect(theirs.status).toBe(201);
  });
});

describe('open invitations per vehicle', () => {
  test('a vehicle holds only so many open invitations at once', async () => {
    sharing.openInvitesPerVehicle = 2;
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    expect((await invite(vehicleId, 'a@example.com')).status).toBe(201);
    expect((await invite(vehicleId, 'b@example.com')).status).toBe(201);

    const over = await invite(vehicleId, 'c@example.com');
    expect(over.status).toBe(429);
    expect(over.headers.get('Retry-After')).toBeNull();
    expect(await errorOf(over)).toBe(
      'This vehicle already has 2 open invitations. Cancel one, or wait until one is answered or expires.'
    );

    const other = await seedVehicle(ctx, { make: 'Mazda', model: '3', year: 2022 });
    expect((await invite(other, 'c@example.com')).status).toBe(201);
  });

  test('expired, accepted and cancelled invitations do not count', async () => {
    sharing.openInvitesPerVehicle = 2;
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const sharee = await createInvitee(ctx, 'limits-sharee');
    const accepted = await json<DataEnvelope<{ id: string }>>(
      await invite(vehicleId, sharee.email)
    );
    await sharee.request('POST', `/api/v1/shares/${accepted.data.id}/accept`);
    const expired = await json<DataEnvelope<{ id: string }>>(
      await invite(vehicleId, 'late@example.com')
    );
    await ctx.sql.run('UPDATE vehicle_shares SET expires_at = 1 WHERE id = ?', [expired.data.id]);
    const cancelled = await json<DataEnvelope<{ id: string }>>(
      await invite(vehicleId, 'gone@example.com')
    );
    await ctx.authed('DELETE', `/api/v1/shares/${cancelled.data.id}`);

    expect((await invite(vehicleId, 'b@example.com')).status).toBe(201);
    expect((await invite(vehicleId, 'c@example.com')).status).toBe(201);
    expect((await invite(vehicleId, 'd@example.com')).status).toBe(429);
  });

  test('sending an expired invitation again counts it as open again', async () => {
    sharing.openInvitesPerVehicle = 1;
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const first = await json<DataEnvelope<{ id: string }>>(
      await invite(vehicleId, 'late@example.com')
    );
    await ctx.sql.run('UPDATE vehicle_shares SET expires_at = 1 WHERE id = ?', [first.data.id]);
    expect((await invite(vehicleId, 'b@example.com')).status).toBe(201);

    const resend = await ctx.authed('POST', `/api/v1/shares/${first.data.id}/resend`);
    expect(resend.status).toBe(429);
    expect(
      await ctx.sql.get('SELECT expires_at FROM vehicle_shares WHERE id = ?', [first.data.id])
    ).toEqual({ expires_at: 1 });
  });
});
