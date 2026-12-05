import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import type { Context } from 'hono';
import { sessionWithGrants } from '../../api/auth/lucia';
import { ownDriverId } from '../../api/drivers/repository';
import { appContext, repos } from '../../app-context';
import type { Vehicle } from '../../db/schema';
import { users } from '../../db/schema';
import { countStatements } from '../../db/statement-count';
import { ScopeNotLoadedError } from '../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../test-helpers/invitee';
import { seedVehicle } from '../../test-helpers/seed';
import {
  assignServerRole,
  carAtCheck,
  grantSnapshot,
  type LoadedCar,
  loadingResolverFor,
  loadResolver,
  memberAccessFor,
  primeRequestResolver,
  resolverFor,
  shareRoleId,
  snapshotUnion,
  vehicleResources,
} from '../grants';
import { PERMISSION_REGISTRY } from '../registry';
import type { Decision, LoadingResolver, Resolver, Resource } from '../resolve';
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
    'leftover',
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
    leftover,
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
  for (const holder of [leftover.id, ctx.user.id]) {
    await ctx.sql.run(
      'INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES (?, ?, ?, ?)',
      [`ra-${holder}`, holder, shareRoleId('editor'), vehicleId]
    );
    await override(holder, 'vehicle', vehicleId, 'vehicle.expense.write', 'allow');
  }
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
    leftover: leftover.id,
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

  test.each([
    ['an owner without the demo role', false],
    ['an owner holding the demo role', true],
  ])(
    'the session statement primes a resolver that decides like the per-part loaders, with %s',
    async (_, demoOwner) => {
      if (demoOwner) await assignServerRole(db(), ctx.user.id, DEMO_ROLE_KEY);
      const cars = [vehicleId, otherVehicleId, 'no-such-car'];
      const old = await memberAccessFor(Object.values(people), cars);
      const lucia = appContext().lucia;
      for (const [person, userId] of Object.entries(people)) {
        const sessionId = (await lucia.createSession(userId, {})).id;
        const prefetched = await sessionWithGrants(db(), sessionId, cars);
        const [, user] = prefetched.lookup;
        if (!user) throw new Error(`expected a session for ${person}`);
        const vars = new Map<string, unknown>();
        const c = {
          get: (k: string) => vars.get(k),
          set: (k: string, v: unknown) => vars.set(k, v),
        } as unknown as Context;
        const attributes = user.attributes as { disabledAt?: unknown; demo?: boolean };
        const actor = {
          userId,
          disabled: attributes.disabledAt != null,
          demo: attributes.demo === true,
        };
        primeRequestResolver(c, actor, prefetched.grantRows, cars);
        const primed = vars.get('resolver') as LoadingResolver;
        const { statements } = await countStatements(() => primed.load(resourcesFor(userId)));
        expect({ person, statements }).toEqual({ person, statements: 0 });
        expect({ person, decisions: decisions(primed, userId) }).toEqual({
          person,
          decisions: decisions(old.resolvers.get(userId) as Resolver, userId),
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

  test('binds each requested car id once', () => {
    const { params } = new SQLiteSyncDialect().sqlToQuery(
      snapshotUnion('someone', ['car-a', 'car-b'])
    );
    expect(params.filter((p) => p === 'car-a')).toHaveLength(1);
    expect(params.filter((p) => p === 'car-b')).toHaveLength(1);
  });

  test('a very large car list still loads in one statement', async () => {
    const absent = Array.from({ length: 14000 }, (_, i) => `absent-car-${i}`);
    const { result, statements } = await countStatements(() =>
      grantSnapshot(db(), people.editor as string, [vehicleId, ...absent, otherVehicleId])
    );
    expect(statements).toBe(1);
    expect(result.vehicles.get(vehicleId)?.member).toBe(true);
    expect(result.vehicles.get('absent-car-0')).toBeNull();
  });

  test('the session statement loads a very large car list in one statement', async () => {
    const userId = people.editor as string;
    const sessionId = (await appContext().lucia.createSession(userId, {})).id;
    const cars = [vehicleId, ...Array.from({ length: 14000 }, (_, i) => `absent-${i}`)];
    const { result, statements } = await countStatements(() =>
      sessionWithGrants(db(), sessionId, cars)
    );
    expect(statements).toBe(1);
    expect(result.lookup[1]?.id).toBe(userId);
    expect(result.grantRows.some((row) => row.k === 'veh' && row.a === vehicleId)).toBe(true);
  });

  test('returns each car row, the own driver and the owner currency as the separate reads do', async () => {
    const share = await ctx.authed('PUT', `/api/v1/vehicles/${otherVehicleId}/car-share`, {
      enabled: true,
    });
    expect(share.status).toBe(200);
    await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
    const cars = [vehicleId, otherVehicleId, 'no-such-car'];
    for (const userId of Object.values(people)) {
      const loaded = new Map<string, LoadedCar>();
      await grantSnapshot(db(), userId, cars, loaded);
      expect(loaded.has('no-such-car')).toBe(false);
      for (const id of [vehicleId, otherVehicleId]) {
        const prefs = await repos().preferences.getByUserId(ctx.user.id);
        expect(loaded.get(id)).toEqual({
          vehicle: (await repos().vehicles.findById(id)) as Vehicle,
          ownDriverId: await ownDriverId(db(), id, userId),
          ownerCurrency: prefs?.currencyUnit ?? null,
          insertionOrder: expect.anything(),
        });
      }
    }
    const ownerCar = new Map<string, LoadedCar>();
    await grantSnapshot(db(), ctx.user.id, [otherVehicleId], ownerCar);
    expect(ownerCar.get(otherVehicleId)?.ownDriverId).not.toBeNull();
    expect(ownerCar.get(otherVehicleId)?.vehicle.carShareEnabled).toBe(true);
    expect(ownerCar.get(otherVehicleId)?.ownerCurrency).toBe('JPY');
  });

  test('a car from the check is only handed out when the request may read it', async () => {
    const cars = [vehicleId, otherVehicleId, 'no-such-car'];
    const actorOf = async (userId: string) => {
      const lucia = appContext().lucia;
      const { user } = await lucia.validateSession((await lucia.createSession(userId, {})).id);
      if (!user) throw new Error(`expected a session for ${userId}`);
      return { userId, disabled: user.disabled, demo: user.demo };
    };
    const requestAs = async (userId: string, actorId = userId) => {
      const vars = new Map<string, unknown>([
        ['user', { id: userId }],
        ['actor', await actorOf(actorId)],
      ]);
      const c = {
        get: (k: string) => vars.get(k),
        set: (k: string, v: unknown) => vars.set(k, v),
      } as unknown as Context;
      await loadResolver(c, vehicleResources(cars));
      return (id: string) => carAtCheck(c, id)?.vehicle.id;
    };
    const handed = async (person: string) => {
      const carOf = await requestAs(people[person] as string);
      return cars.map(carOf);
    };
    expect((await actorOf(people.disabled as string)).disabled).toBe(true);
    expect((await actorOf(people.demoStranger as string)).demo).toBe(true);
    const none = [undefined, undefined, undefined];
    const expectHanded = async (expected: Record<string, (string | undefined)[]>) => {
      for (const [person, carsFor] of Object.entries(expected)) {
        expect({ person, cars: await handed(person) }).toEqual({ person, cars: carsFor });
      }
    };
    await expectHanded({
      owner: [vehicleId, otherVehicleId, undefined],
      coOwner: [vehicleId, undefined, undefined],
      editor: [vehicleId, otherVehicleId, undefined],
      viewer: [vehicleId, undefined, undefined],
      stranger: none,
      pending: none,
      deniedRead: none,
      leftover: none,
      disabled: none,
      demoStranger: none,
    });
    const foreignActor = await requestAs(people.viewer as string, people.owner as string);
    expect(cars.map(foreignActor)).toEqual(none);

    await assignServerRole(db(), ctx.user.id, DEMO_ROLE_KEY);
    await expectHanded({
      owner: [vehicleId, otherVehicleId, undefined],
      demoStranger: [vehicleId, otherVehicleId, undefined],
      stranger: none,
      disabled: none,
    });
  });

  test('car roles and overrides count only through an accepted share', async () => {
    const none = { roles: [], overrides: [] };
    for (const userId of [people.leftover, people.owner] as string[]) {
      const { vehicles } = await grantSnapshot(db(), userId, [vehicleId]);
      expect(vehicles.get(vehicleId)?.member).toBe(false);
      expect(vehicles.get(vehicleId)?.grants).toEqual(none);
    }
  });

  test('loads cars as they are asked for and refuses any car never loaded', async () => {
    const resolver = await loadingResolverFor(people.editor as string);
    const car = (id: string): Resource => ({ kind: 'vehicle', vehicleId: id });
    const first = await countStatements(() => resolver.load([car(vehicleId)]));
    expect(first.statements).toBe(1);
    expect(resolver.can('vehicle.read', car(vehicleId)).allow).toBe(true);
    expect(() => resolver.can('vehicle.read', car(otherVehicleId))).toThrow(ScopeNotLoadedError);
    const second = await countStatements(() =>
      resolver.load([car(vehicleId), car(otherVehicleId)])
    );
    expect(second.statements).toBe(1);
    expect(resolver.can('vehicle.read', car(otherVehicleId)).allow).toBe(true);
    expect(resolver.can('vehicle.write', car(otherVehicleId)).allow).toBe(false);
    expect(resolver.can('vehicle.expense.write', car(vehicleId)).allow).toBe(true);
    const again = await countStatements(() => resolver.load([car(vehicleId), car(otherVehicleId)]));
    expect(again.statements).toBe(0);
    await resolver.load([car('no-such-car')]);
    expect(resolver.can('vehicle.read', car('no-such-car'))).toEqual({
      allow: false,
      reason: 'not_found',
    });
  });
});
