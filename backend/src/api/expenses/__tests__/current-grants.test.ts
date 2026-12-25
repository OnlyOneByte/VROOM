import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Context } from 'hono';
import { appContext } from '../../../app-context';
import { traceStatements } from '../../../db/statement-count';
import { loadingResolverFor, vehicleResources } from '../../../permissions/grants';
import type { Resolver } from '../../../permissions/resolve';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { withCurrentGrants } from '../current-grants';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function car(): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/vehicles', {
    make: 'Grant',
    model: 'A',
    year: 2020,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { data: { id: string } }).data.id;
}

async function requestOn(vehicleId: string, withActor: boolean) {
  const earlier = await loadingResolverFor(ctx.user.id);
  await earlier.load(vehicleResources([vehicleId]));
  const vars = new Map<string, unknown>([
    ['user', { id: ctx.user.id }],
    ['resolver', earlier],
  ]);
  if (withActor) vars.set('actor', { userId: ctx.user.id, disabled: false, demo: false });
  const c = {
    get: (key: string) => vars.get(key),
    set: (key: string, value: unknown) => vars.set(key, value),
  } as unknown as Context;
  return { c, earlier };
}

const writes = (resolver: Resolver, vehicleId: string) =>
  resolver.can('vehicle.expense.write', { kind: 'vehicle', vehicleId }).allow;

describe('withCurrentGrants', () => {
  for (const withActor of [true, false]) {
    test(`checks the cars on their current grants, not the request's earlier ones, and puts the earlier resolver back (request actor: ${withActor})`, async () => {
      const vehicleId = await car();
      const { c, earlier } = await requestOn(vehicleId, withActor);
      await ctx.sql.run('UPDATE vehicles SET archived_at = created_at WHERE id = ?', [vehicleId]);
      const seen: boolean[] = [];
      const check = withCurrentGrants(c, [vehicleId], async () => {
        seen.push(writes(c.get('resolver'), vehicleId));
        throw new Error('refused');
      });
      const { live } = await traceStatements(() =>
        check([], appContext().asyncDb).catch((error: Error) => error.message)
      );
      expect(seen).toEqual([false]);
      expect(writes(earlier, vehicleId)).toBe(true);
      expect(c.get('resolver')).toBe(earlier);
      expect(live.sent).toHaveLength(withActor ? 1 : 2);
    });
  }

  test('keeps the current grants on the request once the check passes, so the response is filtered by them', async () => {
    const vehicleId = await car();
    const { c, earlier } = await requestOn(vehicleId, true);
    await ctx.sql.run('UPDATE vehicles SET archived_at = created_at WHERE id = ?', [vehicleId]);
    await withCurrentGrants(c, [vehicleId], async () => {})([], appContext().asyncDb);
    expect(c.get('resolver')).not.toBe(earlier);
    expect(writes(c.get('resolver'), vehicleId)).toBe(false);
  });
});
