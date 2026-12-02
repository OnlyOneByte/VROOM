import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { expenses, reminders, vehicleDrivers, vehicleShares, vehicles } from '../../db/schema';
import { countStatements } from '../../db/statement-count';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../test-helpers/http-client';
import { createInvitee } from '../../test-helpers/invitee';
import { shareCar } from '../../test-helpers/members';
import { seedVehicle } from '../../test-helpers/seed';
import { enableCarShareInTwoStatements, listDrivers, setCarShare } from '../drivers/repository';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const STAMPS = ['id', 'groupId', 'createdAt', 'updatedAt'];

function withoutStamps<T extends Record<string, unknown>>(row: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !STAMPS.includes(key)));
}

describe('signed-out writes never reach the database', () => {
  test.each([
    ['/api/v1/shares', { vehicleId: 'car', email: 'a@b.c', level: 'viewer' }],
    ['/api/v1/sync', {}],
    ['/api/v1/expenses/split', {}],
  ])('POST %s without a session', async (path, body) => {
    const { result, statements } = await countStatements(() => ctx.anon('POST', path, body));
    expect(result.status).toBe(401);
    expect(statements).toBe(0);
  });
});

describe('a write guarded by the seen currency', () => {
  test('a car is saved exactly as the plain insert saves it, and only at that currency', async () => {
    const row = { userId: ctx.user.id, make: 'Make', model: 'Model', year: 2020 };
    expect(await repos().vehicles.createIfCurrency(row, 'EUR')).toBeNull();
    const guarded = await repos().vehicles.createIfCurrency(row, 'USD');
    const plain = await repos().vehicles.create(row);
    expect(guarded && withoutStamps(guarded)).toEqual(withoutStamps(plain));
    const saved = await appContext()
      .asyncDb.select()
      .from(vehicles)
      .where(eq(vehicles.userId, ctx.user.id));
    expect(saved.map(withoutStamps)).toEqual([withoutStamps(plain), withoutStamps(plain)]);
  });

  test('a split is saved as the transaction path saves it, and only at that currency', async () => {
    const first = await seedVehicle(ctx);
    const second = await seedVehicle(ctx);
    const data = {
      splitConfig: {
        method: 'even' as const,
        vehicleIds: [first, second],
      },
      category: 'maintenance',
      date: new Date('2026-03-01T00:00:00Z'),
      totalAmount: 10_001,
      tags: ['shop'],
      description: 'Tyres',
    };
    const owner = { ownerId: ctx.user.id, createdBy: null, payerFor: () => null };
    expect(
      await repos().expenses.createSplitExpenseIfCurrency(data as never, owner, 'EUR', 'USD')
    ).toBeNull();
    const guarded = await repos().expenses.createSplitExpenseIfCurrency(
      data as never,
      owner,
      'USD',
      'USD'
    );
    const plain = await repos().expenses.createSplitExpense(data as never, owner);
    expect(guarded?.map(withoutStamps)).toEqual(plain.map(withoutStamps));
    const all = await appContext().asyncDb.select().from(expenses);
    expect(all).toHaveLength(4);
  });

  test.skipIf(!ON_POSTGRES)(
    'a reminder and its cars are saved as the transaction path saves them',
    async () => {
      const car = await seedVehicle(ctx);
      const row = {
        userId: ctx.user.id,
        name: 'Oil',
        type: 'notification',
        frequency: 'monthly',
        startDate: new Date('2026-03-01T00:00:00Z'),
      };
      const reminderRepo = repos().reminders;
      expect(
        await reminderRepo.createWithVehiclesIfCurrency(row, [car], ctx.user.id, 'EUR')
      ).toBeNull();
      expect(await appContext().asyncDb.select().from(reminders)).toEqual([]);
      const guarded = await reminderRepo.createWithVehiclesIfCurrency(
        row,
        [car],
        ctx.user.id,
        'USD'
      );
      const plain = await reminderRepo.createWithVehicles(row, [car]);
      expect(guarded && withoutStamps(guarded.reminder)).toEqual(withoutStamps(plain.reminder));
      const stored = await reminderRepo.findByIdWithVehicles(guarded?.reminder.id ?? '');
      expect(stored?.vehicleIds).toEqual([car]);
    }
  );
});

describe.skipIf(!ON_POSTGRES)('turning car sharing on', () => {
  async function carWithPeople(): Promise<string> {
    const car = await seedVehicle(ctx);
    const member = await createInvitee(ctx, `member-${car}`, 'Member');
    await shareCar(ctx, car, member, 'editor');
    await appContext()
      .asyncDb.insert(vehicleDrivers)
      .values([
        {
          vehicleId: car,
          userId: null,
          name: 'Guest',
          color: 'chart-2',
          createdBy: ctx.user.id,
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          vehicleId: car,
          userId: member.id,
          name: 'Old name',
          color: 'chart-5',
          archivedAt: new Date('2026-01-02T00:00:00Z'),
          createdBy: member.id,
          createdAt: new Date('2026-01-02T00:00:00Z'),
        },
      ]);
    return car;
  }

  const shape = (drivers: Awaited<ReturnType<typeof listDrivers>>, car: string) =>
    drivers.map(({ id: _id, vehicleId, userId, ...rest }) => ({
      ...rest,
      car: vehicleId === car,
      who: userId === ctx.user.id ? 'owner' : userId ? 'member' : 'guest',
    }));

  test('gives the same drivers, in the same order, as the transaction path', async () => {
    const fast = await carWithPeople();
    const slow = await carWithPeople();
    const db = appContext().asyncDb;
    const viaTwo = await enableCarShareInTwoStatements(db, fast);
    await setCarShare(db, slow, true);
    const viaTransaction = await listDrivers(db, slow);
    expect(shape(viaTwo ?? [], fast)).toEqual(shape(viaTransaction, slow));
    expect(shape(await listDrivers(db, fast), fast)).toEqual(shape(viaTransaction, slow));
    const [car] = await db.select().from(vehicles).where(eq(vehicles.id, fast));
    expect(car?.carShareEnabled).toBe(true);
  });

  test('two requests at once both succeed and leave one driver per person', async () => {
    const car = await carWithPeople();
    const turnOn = () => ctx.authed('PUT', `/api/v1/vehicles/${car}/car-share`, { enabled: true });
    const responses = await Promise.all([turnOn(), turnOn()]);
    expect(responses.map((res) => res.status)).toEqual([200, 200]);
    const stored = await listDrivers(appContext().asyncDb, car);
    const people = stored.flatMap((d) => (d.userId ? [d.userId] : []));
    expect(people).toHaveLength(new Set(people).size);
    expect(people).toHaveLength(2);
    const storedIds = stored.map((d) => d.id).sort();
    for (const res of responses) {
      const body = (await res.json()) as { data: { drivers: { id: string }[] } };
      expect(body.data.drivers.map((d) => d.id).sort()).toEqual(storedIds);
    }
  });
});

describe('guarded writes refuse a currency the owner no longer has', () => {
  test('financing update and claim creation', async () => {
    const car = await seedVehicle(ctx);
    const financing = await repos().financing.create({
      vehicleId: car,
      provider: 'Bank',
      originalAmount: 1_000_000,
      termMonths: 36,
      startDate: new Date('2026-01-01T00:00:00Z'),
      paymentAmount: 30_000,
    });
    expect(
      await repos().financing.updateIfCurrency(
        financing.id,
        { provider: 'Other' },
        ctx.user.id,
        'EUR'
      )
    ).toBeNull();
    const updated = await repos().financing.updateIfCurrency(
      financing.id,
      { provider: 'Other' },
      ctx.user.id,
      'USD'
    );
    expect(updated?.provider).toBe('Other');
    const policy = await repos().insurancePolicies.create(
      { company: 'Carrier', terms: [] },
      ctx.user.id
    );
    const claim = { claimDate: new Date('2026-02-01T00:00:00Z'), claimType: 'collision' };
    expect(
      await repos().insuranceClaims.createIfCurrency(policy.id, claim, ctx.user.id, 'EUR')
    ).toBeNull();
    const created = await repos().insuranceClaims.createIfCurrency(
      policy.id,
      claim,
      ctx.user.id,
      'USD'
    );
    expect(created?.claimType).toBe('collision');
  });
});

describe('the invite context read', () => {
  test('matches the separate reads it replaces', async () => {
    const car = await seedVehicle(ctx);
    const invitee = await createInvitee(ctx, 'ctx-invitee');
    const db = appContext().asyncDb;
    const shares = repos().vehicleShares;
    for (const [id, invitedEmail, expiresAt] of [
      ['ctx-old', invitee.email, new Date('2020-01-01T00:00:00Z')],
      ['ctx-live', invitee.email.toUpperCase(), new Date('2099-01-01T00:00:00Z')],
      ['ctx-other', 'someone@else.test', new Date('2099-01-01T00:00:00Z')],
    ] as const) {
      await db.insert(vehicleShares).values({
        id,
        vehicleId: car,
        ownerId: ctx.user.id,
        level: 'viewer',
        status: 'pending',
        invitedEmail,
        expiresAt,
      });
    }
    const email = invitee.email.toLowerCase();
    const read = await shares.inviteContext(car, ctx.user.id, email);
    const { findInviteeId } = await import('../shares/repository');
    const inviteeId = await findInviteeId(db, email);
    expect(read).toEqual({
      ownerEmail: ctx.user.email,
      inviteeId,
      existing: await shares.findActiveInvite(car, email, inviteeId),
      openInvites: await shares.countOpenInvites(car),
    });
    expect(read.existing?.id).toBe('ctx-live');
  });
});
