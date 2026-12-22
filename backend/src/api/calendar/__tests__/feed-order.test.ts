import { afterEach, beforeEach, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import {
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  reminders,
  reminderVehicles,
  vehicleFinancing,
  vehicles,
} from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { buildFeedEvents } from '../feed-events';

const db = () => appContext().asyncDb;
const NOW = new Date('2027-01-01T09:00:00.000Z');
const SHARED_DAY = new Date('2027-03-10T12:00:00.000Z');
const OPTIONS = {
  reminders: true,
  insurance: true,
  loans: true,
  vehicleNames: false,
  amounts: false,
};

let ctx: TestApp;
let carId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  const [car] = await db()
    .insert(vehicles)
    .values({ userId: ctx.user.id, make: 'Kia', model: 'Niro', year: 2022 })
    .returning();
  carId = car?.id ?? '';
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

async function seedReminder(id: string, createdAt: Date) {
  await db().insert(reminders).values({
    id,
    userId: ctx.user.id,
    name: id,
    type: 'notification',
    frequency: 'yearly',
    startDate: SHARED_DAY,
    nextDueDate: SHARED_DAY,
    createdAt,
  });
  await db().insert(reminderVehicles).values({ reminderId: id, vehicleId: carId });
}

async function seedRenewal(id: string, createdAt: Date) {
  const [policy] = await db()
    .insert(insurancePolicies)
    .values({ userId: ctx.user.id, company: 'Acme' })
    .returning();
  await db()
    .insert(insuranceTerms)
    .values({
      id,
      policyId: policy?.id ?? '',
      startDate: new Date('2026-03-10T12:00:00.000Z'),
      endDate: SHARED_DAY,
      createdAt,
    });
  await db().insert(insuranceTermVehicles).values({ termId: id, vehicleId: carId });
}

async function seedLoan(id: string, createdAt: Date) {
  await db()
    .insert(vehicleFinancing)
    .values({
      id,
      vehicleId: carId,
      provider: 'Bank',
      originalAmount: 1_200_000,
      termMonths: 1,
      startDate: new Date('2027-02-10T12:00:00.000Z'),
      paymentAmount: 1_200_000,
      createdAt,
    });
}

test('events on the same day are ordered by when their record was created, then by id', async () => {
  await seedRenewal('term-made-third', new Date('2026-03-01T00:00:00.000Z'));
  await seedLoan('loan-made-second', new Date('2026-02-01T00:00:00.000Z'));
  await seedReminder('zz-made-first', new Date('2026-01-01T00:00:00.000Z'));
  await seedReminder('bb-made-last', new Date('2026-04-01T00:00:00.000Z'));
  await seedReminder('aa-made-last', new Date('2026-04-01T00:00:00.000Z'));

  const events = await buildFeedEvents(ctx.user.id, OPTIONS, NOW);

  expect(events.filter((e) => e.date === '2027-03-10').map((e) => e.uid)).toEqual([
    'reminder-zz-made-first-20270310@vroom',
    'loan-loan-made-second-20270310@vroom',
    'insurance-term-made-third-20270310@vroom',
    'reminder-aa-made-last-20270310@vroom',
    'reminder-bb-made-last-20270310@vroom',
  ]);
});
