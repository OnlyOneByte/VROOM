import { afterEach, beforeEach, expect, test } from 'bun:test';
import { seedGarage } from '../../../scripts/seed';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { buildFeedEvents } from '../feed-events';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedGarage(ctx.user.id);
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

const OPTIONS = {
  reminders: true,
  insurance: true,
  loans: true,
  vehicleNames: false,
  amounts: false,
};

const kinds = async () =>
  new Set((await buildFeedEvents(ctx.user.id, OPTIONS)).map((e) => e.uid.split('-')[0]));

test('archived cars drop their reminders, renewals and loan payments from the feed', async () => {
  const before = await kinds();
  expect(before.has('insurance')).toBe(true);
  expect(before.has('loan')).toBe(true);

  await ctx.sql.run('UPDATE vehicles SET archived_at = 1700000000 WHERE user_id = ?', [
    ctx.user.id,
  ]);

  expect([...(await kinds())]).toEqual([]);
});
