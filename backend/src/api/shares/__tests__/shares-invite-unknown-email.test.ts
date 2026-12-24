import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { DEMO_USER_EMAIL, DEMO_USER_ID } from '../../auth/demo-account';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface InviteBody {
  success: boolean;
  data: Record<string, unknown>;
  message: string;
}

async function seedUser(id: string, email: string): Promise<void> {
  await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
    id,
    email,
    'Someone',
  ]);
}

async function shareRow(
  id: unknown
): Promise<{ shared_with_id: string | null; invited_email: string }> {
  return (await ctx.sql.get(
    'SELECT shared_with_id, invited_email FROM vehicle_shares WHERE id = ?',
    [String(id)]
  )) as { shared_with_id: string | null; invited_email: string };
}

async function invite(vehicleId: string, email: string) {
  const res = await ctx.authed('POST', '/api/v1/shares', { vehicleId, email, level: 'viewer' });
  return { status: res.status, body: await json<InviteBody>(res) };
}

function withoutRowFields(body: InviteBody) {
  const {
    id: _id,
    vehicleId: _vehicleId,
    invitedEmail: _email,
    sharedWithEmail: _shown,
    createdAt: _created,
    expiresAt: _expires,
    updatedAt: _updated,
    ...rest
  } = body.data;
  return { ...body, data: rest };
}

describe('POST /api/v1/shares answers the same way for every email', () => {
  test('an email with an account and one without get the same status and body', async () => {
    const first = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const second = await seedVehicle(ctx, { make: 'Mazda', model: '3', year: 2022 });
    await seedUser('u-known', 'known@example.com');

    const known = await invite(first, 'known@example.com');
    const unknown = await invite(second, 'nobody-here@example.com');

    expect(known.status).toBe(201);
    expect(unknown.status).toBe(201);
    expect(Object.keys(known.body.data).sort()).toEqual(Object.keys(unknown.body.data).sort());
    expect(withoutRowFields(known.body)).toEqual(withoutRowFields(unknown.body));
    expect(known.body.data.sharedWithId).toBeNull();
    expect((await shareRow(known.body.data.id)).shared_with_id).toBe('u-known');
    expect((await shareRow(unknown.body.data.id)).shared_with_id).toBeNull();
  });

  test('the stored email is lowercased and only an exact account match is used', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await seedUser('u-mixed', 'Mixed.Case@Example.com');

    const { status, body } = await invite(vehicleId, 'MIXED.case@example.COM');

    expect(status).toBe(201);
    expect(await shareRow(body.data.id)).toEqual({
      shared_with_id: null,
      invited_email: 'mixed.case@example.com',
    });
  });

  test('a second invite to the same email for the same vehicle is a conflict either way', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await seedUser('u-known', 'known@example.com');

    expect((await invite(vehicleId, 'nobody-here@example.com')).status).toBe(201);
    expect((await invite(vehicleId, 'Nobody-Here@example.com')).status).toBe(409);
    expect((await invite(vehicleId, 'known@example.com')).status).toBe(201);
    expect((await invite(vehicleId, 'KNOWN@example.com')).status).toBe(409);
  });

  test('the owner sees every unaccepted invite as pending, with no invitee id', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await seedUser('u-known', 'known@example.com');
    await invite(vehicleId, 'nobody-here@example.com');
    await invite(vehicleId, 'known@example.com');

    const res = await ctx.authed('GET', `/api/v1/shares/vehicle/${vehicleId}`);
    const granted = (await json<{ data: Record<string, unknown>[] }>(res)).data;

    const rows = granted.map((s) => [
      s.sharedWithEmail,
      s.status,
      s.sharedWithId,
      s.sharedWithName,
    ]);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        ['nobody-here@example.com', 'pending', null, null],
        ['known@example.com', 'pending', null, null],
      ])
    );
  });
});

describe('a pending invite attaches when that email signs up', () => {
  test('two concurrent invites to the same new email leave one pending invite', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });

    const results = await Promise.all([
      invite(vehicleId, 'race@example.com'),
      invite(vehicleId, 'race@example.com'),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(
      await ctx.sql.get(
        "SELECT count(*) AS n FROM vehicle_shares WHERE invited_email = 'race@example.com'"
      )
    ).toEqual({ n: 1 });
  });

  test('the new account receives the invite and the owner sees no change', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, 'later@example.com');
    const ownerList = `/api/v1/shares/vehicle/${vehicleId}`;
    const grantedBefore = await (await ctx.authed('GET', ownerList)).text();

    const { resolveNewUser } = await import('../../auth/new-user');
    const result = await resolveNewUser('google', {
      providerAccountId: 'g-later',
      email: 'Later@Example.com',
      displayName: 'Later',
    });
    if (!('userId' in result)) throw new Error('expected a new user');

    expect((await shareRow(body.data.id)).shared_with_id).toBe(result.userId);
    expect(await (await ctx.authed('GET', ownerList)).text()).toBe(grantedBefore);
  });
});

describe('an invite only reaches the account with exactly its email', () => {
  async function signUp(email: string, providerAccountId: string) {
    const { resolveNewUser } = await import('../../auth/new-user');
    const result = await resolveNewUser('google', {
      providerAccountId,
      email,
      displayName: 'Someone',
    });
    if (!('userId' in result)) throw new Error('expected a new user');
    return result.userId;
  }

  test('a second account whose email differs only by case is refused and gets no invite', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await seedUser('u-exact', 'twin@example.com');

    const { resolveNewUser } = await import('../../auth/new-user');
    const result = await resolveNewUser('google', {
      providerAccountId: 'g-twin',
      email: 'Twin@Example.com',
      displayName: 'Someone',
    });
    const { body } = await invite(vehicleId, 'twin@example.com');

    expect(result).toEqual({ redirect: expect.stringContaining('auth_error=email_exists') });
    expect(
      await ctx.sql.all("SELECT id FROM users WHERE lower(email) = 'twin@example.com'")
    ).toEqual([{ id: 'u-exact' }]);
    expect((await shareRow(body.data.id)).shared_with_id).toBe('u-exact');
  });

  test('an invite reaches only the account with the exact lowercased email', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await seedUser('u-exact', 'twin@example.com');
    await seedUser('u-near', 'twin.other@example.com');

    const { body } = await invite(vehicleId, 'TWIN@example.com');

    expect(await shareRow(body.data.id)).toEqual({
      shared_with_id: 'u-exact',
      invited_email: 'twin@example.com',
    });
  });

  test('a mixed-case signup is stored lowercased and still receives its invite', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, 'Later.Twin@Example.com');
    expect((await shareRow(body.data.id)).shared_with_id).toBeNull();

    const userId = await signUp('LATER.twin@example.COM', 'g-later-twin');

    expect(await ctx.sql.get('SELECT email FROM users WHERE id = ?', [userId])).toEqual({
      email: 'later.twin@example.com',
    });
    expect((await shareRow(body.data.id)).shared_with_id).toBe(userId);
  });

  test('a signup stores its email lowercased', async () => {
    const userId = await signUp('New.Person@Example.com', 'g-new');
    expect(await ctx.sql.get('SELECT email FROM users WHERE id = ?', [userId])).toEqual({
      email: 'new.person@example.com',
    });
  });

  test('a signup still succeeds when its invites cannot be attached', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, 'blocked@example.com');
    const restore = await failWrites(ctx.sql, {
      name: 'refuse_attach',
      table: 'vehicle_shares',
      event: 'UPDATE OF shared_with_id',
      message: 'refused',
    });
    let userId: string;
    try {
      userId = await signUp('blocked@example.com', 'g-blocked');
    } finally {
      await restore();
    }

    expect(await ctx.sql.get('SELECT id FROM users WHERE id = ?', [userId])).toEqual({
      id: userId,
    });
    expect((await shareRow(body.data.id)).shared_with_id).toBeNull();
  });
});

describe('reserved accounts', () => {
  const shareCount = async () =>
    Number(((await ctx.sql.get('SELECT COUNT(*) AS n FROM vehicle_shares')) as { n: number }).n);

  test.each([
    ['while it has no account', false],
    ['while it has an account', true],
  ])('the demo garage address cannot be invited %s', async (_, exists) => {
    if (exists) await seedUser(DEMO_USER_ID, DEMO_USER_EMAIL);
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const before = await shareCount();
    const { status } = await invite(vehicleId, DEMO_USER_EMAIL.toUpperCase());
    expect(status).toBe(400);
    expect(await shareCount()).toBe(before);
  });
});
