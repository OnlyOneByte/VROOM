import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../app-context';
import {
  permissionOverrides,
  roleAssignments,
  rolePermissions,
  roles,
  users,
  vehicleShares,
} from '../../db/schema';
import { traceStatements } from '../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../test-helpers/invitee';
import { traceRequest } from '../../test-helpers/query-trace';
import { seedVehicle } from '../../test-helpers/seed';
import { assignServerRole, memberAccessFor, resolverFor, vehicleResources } from '../grants';
import { PERMISSION_REGISTRY } from '../registry';

const VEHICLE_PERMISSIONS = PERMISSION_REGISTRY.list
  .filter((d) => d.scope === 'vehicle')
  .map((d) => d.id);

let ctx: TestApp;
let cars: string[];
let people: Invitee[];

const db = () => appContext().asyncDb;

beforeEach(async () => {
  ctx = await createTestApp();
  cars = [
    await seedVehicle(ctx, { nickname: 'shared' }),
    await seedVehicle(ctx, { nickname: 'b' }),
  ];
  people = [];
  for (const name of ['co', 'editor', 'viewer', 'disabled', 'pending', 'stranger', 'demo-owner']) {
    people.push(await createInvitee(ctx, `members-${name}`));
  }
  const [co, editor, viewer, disabled, pending, , demoOwner] = people;
  await co?.acceptShare(cars[0] as string, 'co_owner');
  await editor?.acceptShare(cars[0] as string, 'editor');
  await editor?.acceptShare(cars[1] as string, 'viewer');
  await viewer?.acceptShare(cars[0] as string, 'viewer');
  await disabled?.acceptShare(cars[0] as string, 'editor');
  await db()
    .update(users)
    .set({ disabledAt: new Date() })
    .where(eq(users.id, disabled?.id ?? ''));
  await ctx.authed('POST', '/api/v1/shares', {
    vehicleId: cars[0],
    email: pending?.email,
    level: 'viewer',
  });
  if (!demoOwner) throw new Error('expected a demo owner');
  const demoRes = await demoOwner.request('POST', '/api/v1/vehicles', {
    make: 'Demo',
    model: 'Car',
    year: 2020,
  });
  const demoCar = ((await demoRes.json()) as { data: { id: string } }).data.id;
  cars.push(demoCar);
  await assignServerRole(db(), demoOwner?.id ?? '', 'demo');
  await db().insert(roles).values({
    id: 'custom-fuel',
    scope: 'vehicle',
    key: null,
    name: 'Fuel keeper',
    builtIn: false,
  });
  await db()
    .insert(rolePermissions)
    .values([
      { roleId: 'custom-fuel', permission: 'vehicle.expense.write' },
      { roleId: 'custom-fuel', permission: 'vehicle.financing.read' },
    ]);
  await db()
    .insert(roleAssignments)
    .values({ userId: viewer?.id ?? '', roleId: 'custom-fuel', scopeId: cars[0] });
  await db()
    .insert(permissionOverrides)
    .values([
      {
        userId: editor?.id ?? '',
        scope: 'vehicle',
        scopeId: cars[0],
        permission: 'vehicle.expense.write',
        effect: 'deny',
      },
      {
        userId: viewer?.id ?? '',
        scope: 'vehicle',
        scopeId: cars[0],
        permission: 'vehicle.trip.read',
        effect: 'allow',
      },
      { userId: co?.id ?? '', scope: 'server', permission: 'vehicle.create', effect: 'deny' },
    ]);
  await db()
    .insert(vehicleShares)
    .values({
      vehicleId: cars[0] as string,
      ownerId: ctx.user.id,
      sharedWithId: people[5]?.id ?? '',
      level: 'editor',
      status: 'declined',
    });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function decisions(resolver: { can: (p: string, r: never) => unknown }, vehicleId: string) {
  return VEHICLE_PERMISSIONS.map((permission) => ({
    permission,
    decision: resolver.can(permission, { kind: 'vehicle', vehicleId } as never),
  }));
}

describe('members snapshot', () => {
  test('each member resolver decides exactly as that member alone would', async () => {
    const userIds = [ctx.user.id, ...people.map((p) => p.id), 'no-such-user'];
    const access = await memberAccessFor(userIds, [...cars, 'no-such-car']);
    for (const userId of userIds) {
      const alone = await resolverFor(userId, vehicleResources([...cars, 'no-such-car']));
      const batched = access.resolvers.get(userId);
      for (const vehicleId of [...cars, 'no-such-car']) {
        const label = { userId, vehicleId };
        expect({ ...label, got: batched && decisions(batched as never, vehicleId) }).toEqual({
          ...label,
          got: decisions(alone as never, vehicleId),
        });
      }
    }
  });

  test('the people list reads people and their grants in one statement', async () => {
    const trace = await traceRequest(() => ctx.authed('GET', `/api/v1/vehicles/${cars[0]}/people`));
    expect(trace.status).toBe(200);
    expect(trace.sql).toHaveLength(2);
    expect(trace.sql.some((q) => /^(begin|savepoint)/i.test(q))).toBe(false);
  });

  test('loads every member and car in one statement', async () => {
    const userIds = [ctx.user.id, ...people.map((p) => p.id)];
    const { live } = await traceStatements(() => memberAccessFor(userIds, cars));
    expect(live.sent.length).toBe(1);
  });
});
