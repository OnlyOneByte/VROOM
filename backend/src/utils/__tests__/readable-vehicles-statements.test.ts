import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { countStatements } from '../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../test-helpers/invitee';
import { seedVehicle } from '../../test-helpers/seed';
import { readableVehicles } from '../vehicle-access';

const CARS = 5;

let ctx: TestApp;
let member: Invitee;
let carIds: string[];

beforeEach(async () => {
  ctx = await createTestApp();
  carIds = [];
  for (let i = 0; i < CARS; i++) {
    carIds.push(await seedVehicle(ctx, { make: `Make${i}`, model: 'X', year: 2021 }));
  }
  member = await createInvitee(ctx, 'rv-member');
  for (const carId of carIds) await member.acceptShare(carId, 'editor');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

describe('readableVehicles over five cars', () => {
  test('the owner reads them all in a fixed number of statements', async () => {
    const { result, statements } = await countStatements(() => readableVehicles(ctx.user.id));
    expect(result.map((v) => v.vehicleId).sort()).toEqual([...carIds].sort());
    expect(statements).toBeLessThanOrEqual(8);
  });

  test('a member with a share on each reads them all in a fixed number of statements', async () => {
    const { result, statements } = await countStatements(() => readableVehicles(member.id));
    expect(result.map((v) => v.vehicleId).sort()).toEqual([...carIds].sort());
    expect(result.every((v) => v.ownerId === ctx.user.id)).toBe(true);
    expect(statements).toBeLessThanOrEqual(12);
  });
});
