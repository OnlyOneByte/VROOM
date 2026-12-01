import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { users } from '../../db/schema';
import { countStatements } from '../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../test-helpers/invitee';
import { seedVehicle } from '../../test-helpers/seed';
import { assignServerRole, grantSnapshot, memberAccessFor, resolverFor } from '../grants';
import { PERMISSION_REGISTRY } from '../registry';
import type { Decision, Resolver, Resource } from '../resolve';
import { DEMO_ROLE_KEY } from '../roles';

let ctx: TestApp;
let vehicleId: string;
let otherVehicleId: string;
let people: Record<string, string>;

const SERVER_PERMISSION = PERMISSION_REGISTRY.list.find((d) => d.scope === 'server')?.id as string;

const db = () => appContext().asyncDb;

async function override(
  userId: string,
  scope: 'server' | 'vehicle',
  scopeId: string | null,
  permission: string,
  effect: string
) {
  await ctx.sql.run(
    'INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, ?, ?, ?, ?)',
    [`po-${userId}-${permission}-${effect}`, userId, scope, scopeId, permission, effect]
  );
}

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
  otherVehicleId = await seedVehicle(ctx, { nickname: 'second' });
  const made = [];
  for (const name of [
    'co',
    'editor',
    'viewer',
    'pending',
    'stranger',
    'demo',
    'denied',
    'allowed',
    'server',
    'disabled',
  ]) {
    made.push(await createInvitee(ctx, `snap-${name}`));
  }
  const [
    coOwner,
    editor,
    viewer,
    pending,
    stranger,
    demoStranger,
    deniedRead,
    allowed,
    serverOverride,
    disabled,
  ] = made as [
    Invitee,
    Invitee,
    Invitee,
    Invitee,
    Invitee,
    Invitee,
    Invitee,
    Invitee,
    Invitee,
    Invitee,
  ];
  await coOwner.acceptShare(vehicleId, 'co_owner');
  await editor.acceptShare(vehicleId, 'editor');
  await editor.acceptShare(otherVehicleId, 'viewer');
  await viewer.acceptShare(vehicleId, 'viewer');
  await deniedRead.acceptShare(vehicleId, 'editor');
  await allowed.acceptShare(vehicleId, 'viewer');
  await disabled.acceptShare(vehicleId, 'editor');
  const invite = await ctx.authed('POST', '/api/v1/shares', {
    vehicleId,
    email: pending.email,
    level: 'editor',
  });
  expect(invite.status).toBe(201);
  await override(deniedRead.id, 'vehicle', vehicleId, 'vehicle.read', 'deny');
  await override(allowed.id, 'vehicle', vehicleId, 'vehicle.expense.write', 'allow');
  await override(serverOverride.id, 'server', null, SERVER_PERMISSION, 'allow');
  await assignServerRole(db(), demoStranger.id, DEMO_ROLE_KEY);
  await db().update(users).set({ disabledAt: new Date() }).where(eq(users.id, disabled.id));
  people = {
    owner: ctx.user.id,
    coOwner: coOwner.id,
    editor: editor.id,
    viewer: viewer.id,
    pending: pending.id,
    stranger: stranger.id,
    demoStranger: demoStranger.id,
    deniedRead: deniedRead.id,
    allowed: allowed.id,
    serverOverride: serverOverride.id,
    disabled: disabled.id,
  };
}, SETUP_TIMEOUT_MS * 2);
afterEach(() => ctx.close());

const sortedRoles = (decision: Decision): Decision =>
  decision.allow ? { ...decision, roleIds: [...decision.roleIds].sort() } : decision;

function resourcesFor(userId: string): Resource[] {
  const cars = [vehicleId, otherVehicleId, 'no-such-car'];
  return [
    { kind: 'server' },
    { kind: 'account', userId },
    ...cars.flatMap((id): Resource[] => [
      { kind: 'vehicle', vehicleId: id },
      { kind: 'vehicle', vehicleId: id, entryCreatedBy: userId },
      { kind: 'vehicle', vehicleId: id, entryCreatedBy: ctx.user.id },
    ]),
  ];
}

function decisions(resolver: Resolver, userId: string) {
  return resourcesFor(userId).map((resource) => ({
    resource,
    rules: resolver
      .rulesFor(resource)
      .map((rule) => JSON.stringify(rule))
      .sort(),
    can: PERMISSION_REGISTRY.list.map(({ id }) => [id, sortedRoles(resolver.can(id, resource))]),
  }));
}

describe('the one-statement permission snapshot', () => {
  test.each([
    ['an owner without the demo role', false],
    ['an owner holding the demo role', true],
  ])(
    'decides exactly like the per-part loaders for every person, with %s',
    async (_, demoOwner) => {
      if (demoOwner) await assignServerRole(db(), ctx.user.id, DEMO_ROLE_KEY);
      const cars = [vehicleId, otherVehicleId, 'no-such-car'];
      const ids = Object.values(people);
      const old = await memberAccessFor(ids, cars);
      for (const [person, userId] of Object.entries(people)) {
        const fromSnapshot = await resolverFor(userId, resourcesFor(userId));
        const fromParts = old.resolvers.get(userId) as Resolver;
        expect({ person, decisions: decisions(fromSnapshot, userId) }).toEqual({
          person,
          decisions: decisions(fromParts, userId),
        });
      }
    }
  );

  test('loads the server grants and every car in one statement', async () => {
    const { result, statements } = await countStatements(() =>
      grantSnapshot(db(), people.editor as string, [vehicleId, otherVehicleId, 'no-such-car'])
    );
    expect(statements).toBe(1);
    expect(result.vehicles.get('no-such-car')).toBeNull();
    expect(result.vehicles.get(vehicleId)?.member).toBe(true);
    expect(result.server.roles.length).toBeGreaterThan(0);
  });
});
