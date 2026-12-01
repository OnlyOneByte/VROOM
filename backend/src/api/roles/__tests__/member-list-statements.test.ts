import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { countStatements } from '../../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let carId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  carId = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2020 });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function addMembers(n: number, prefix: string): Promise<void> {
  for (let i = 0; i < n; i++) {
    const member = await createInvitee(ctx, `${prefix}-${i}`);
    await member.acceptShare(carId, i % 2 ? 'viewer' : 'editor');
  }
}

async function statementsFor(path: string): Promise<number> {
  const { result, statements } = await countStatements(async () => {
    const res = await ctx.authed('GET', path);
    await res.arrayBuffer();
    return res.status;
  });
  expect(result).toBe(200);
  return statements;
}

describe('member lists cost the same whatever the number of members', () => {
  test.each([
    ['the people on a car', () => `/api/v1/vehicles/${carId}/people`],
    ['the shares of a car', () => `/api/v1/shares/vehicle/${carId}`],
    ['the shares the owner granted', () => '/api/v1/shares/granted'],
  ])('%s', async (_name, path) => {
    await addMembers(2, 'few');
    const few = await statementsFor(path());
    await addMembers(4, 'many');
    const many = await statementsFor(path());
    expect(many).toBe(few);
  });
});
