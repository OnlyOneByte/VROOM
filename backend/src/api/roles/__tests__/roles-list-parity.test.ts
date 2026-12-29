import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import { roleAssignments, rolePermissions, roles, users, vehicles } from '../../../db/schema';
import { countStatements } from '../../../db/statement-count';
import { errorHandler, optionalAuth } from '../../../middleware';
import { assignServerRole } from '../../../permissions/grants';
import { routeGuard } from '../../../permissions/route-guard';
import {
  createTestApp,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import { MAX_BIND_PARAMS } from '../../../utils/chunk';
import { permissionsOf, permissionsOfRoles } from '../repository';
import { DEV_REFERENCE_SHA, devRoleRoutes } from './reference/dev-roles-list';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const OWNER = 'rl-owner';
const ADMIN = 'rl-admin';
const OTHER = 'rl-other';
const CAR = 'rl-car';
const OTHER_CAR = 'rl-other-car';

const SERVER_FULL = 'rl-server-full';
const SERVER_EMPTY = 'rl-server-empty';
const VEHICLE_OWN = 'rl-vehicle-own';
const VEHICLE_OWN_EMPTY = 'rl-vehicle-own-empty';
const VEHICLE_FOREIGN = 'rl-vehicle-foreign';

const referenceApp = new Hono();
referenceApp.onError(errorHandler);
referenceApp.use('/api/*', optionalAuth);
referenceApp.use('/api/*', routeGuard);
referenceApp.route('/api/v1/roles', devRoleRoutes);

let ctx: TestApp;
let ownerCookie: string;
let adminCookie: string;

const at = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

async function seed() {
  const db = appContext().asyncDb;
  await db.insert(users).values([
    { id: ADMIN, email: 'rl-admin@test.invalid', displayName: 'Ada' },
    { id: OTHER, email: 'rl-other@test.invalid', displayName: 'Otto' },
  ]);
  await assignServerRole(db, ADMIN, 'admin');
  await assignServerRole(db, OTHER, 'member');
  await db.insert(vehicles).values([
    { id: CAR, userId: OWNER, make: 'Toyota', model: 'Camry', year: 2022 },
    { id: OTHER_CAR, userId: OTHER, make: 'Ford', model: 'Focus', year: 2019 },
  ]);
  await db.insert(roles).values([
    { id: SERVER_FULL, scope: 'server', name: 'Support', color: '#4f46e5', createdAt: at(30) },
    { id: SERVER_EMPTY, scope: 'server', name: 'Nobody', createdAt: at(20) },
    {
      id: VEHICLE_OWN,
      scope: 'vehicle',
      name: 'Detailer',
      color: '#10b981',
      ownerUserId: OWNER,
      createdAt: at(15),
    },
    {
      id: VEHICLE_OWN_EMPTY,
      scope: 'vehicle',
      name: 'Watcher',
      ownerUserId: OWNER,
      createdAt: at(10),
    },
    {
      id: VEHICLE_FOREIGN,
      scope: 'vehicle',
      name: 'Valet',
      ownerUserId: OTHER,
      createdAt: at(5),
    },
  ]);
  await db.insert(rolePermissions).values([
    { roleId: SERVER_FULL, permission: 'server.users.read' },
    { roleId: SERVER_FULL, permission: 'server.audit.read' },
    { roleId: SERVER_FULL, permission: 'server.health.read' },
    { roleId: VEHICLE_OWN, permission: 'vehicle.write' },
    { roleId: VEHICLE_OWN, permission: 'vehicle.expense.read' },
    { roleId: VEHICLE_OWN, permission: 'vehicle.read' },
    { roleId: VEHICLE_FOREIGN, permission: 'vehicle.read' },
  ]);
  await db.insert(roleAssignments).values([
    { id: 'rl-ra-1', userId: OTHER, roleId: SERVER_FULL, scopeId: null, grantedBy: ADMIN },
    { id: 'rl-ra-2', userId: ADMIN, roleId: SERVER_FULL, scopeId: null, grantedBy: ADMIN },
    { id: 'rl-ra-3', userId: OTHER, roleId: VEHICLE_OWN, scopeId: CAR, grantedBy: OWNER },
    { id: 'rl-ra-4', userId: ADMIN, roleId: VEHICLE_OWN, scopeId: CAR, grantedBy: OWNER },
    { id: 'rl-ra-5', userId: OWNER, roleId: VEHICLE_FOREIGN, scopeId: OTHER_CAR, grantedBy: OTHER },
  ]);
}

beforeEach(async () => {
  ctx = await createTestApp({ id: OWNER, email: 'rl-owner@test.invalid', displayName: 'Olive' });
  setSystemTime(NOW);
  await seed();
  ownerCookie = ctx.cookie;
  adminCookie = (await requestAs(ctx, ADMIN)).cookie;
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

type RoleItem = { id: string; permissions: string[] } & Record<string, unknown>;
type Envelope = { success: boolean; data: RoleItem[] };

const headers = (cookie: string) => ({ Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' });

async function answer(app: Hono, path: string, cookie: string) {
  const res = await app.request(path, { headers: headers(cookie) });
  return { status: res.status, body: (await res.json()) as Envelope };
}

const isRolePermissionsRead = (text: string) =>
  /^select ("role_id", )?"permission" from "role_permissions"/i.test(text);

const sorted = (values: string[]) => [...values].sort();

function byRoleId(body: Envelope, normalise: (permissions: string[]) => string[]) {
  const { data, ...envelope } = body;
  const items = Object.fromEntries(
    data.map((item) => [
      item.id,
      JSON.stringify({ ...item, permissions: normalise(item.permissions) }),
    ])
  );
  return { envelope, ids: sorted(data.map((item) => item.id)), items };
}

async function creationTimes(): Promise<Map<string, number>> {
  const rows = await appContext()
    .asyncDb.select({ id: roles.id, createdAt: roles.createdAt })
    .from(roles);
  return new Map(rows.map((row) => [row.id, row.createdAt?.getTime() ?? Number.NaN]));
}

function creationOrder(data: RoleItem[], times: Map<string, number>): number[] {
  return data.map((item) => times.get(item.id) ?? Number.NaN);
}

async function compareWithDev(path: string, cookie: string) {
  const dev = await answer(referenceApp, path, cookie);
  const mine = await answer(ctx.app, path, cookie);
  expect(dev.status).toBe(200);
  expect(mine.status).toBe(dev.status);
  for (const item of mine.body.data) expect(item.permissions).toEqual(sorted(item.permissions));
  expect(byRoleId(mine.body, (permissions) => permissions)).toEqual(byRoleId(dev.body, sorted));
  const times = await creationTimes();
  const mineOrder = creationOrder(mine.body.data, times);
  expect(mineOrder).toEqual(creationOrder(dev.body.data, times));
  expect(mineOrder).toEqual([...mineOrder].sort((a, b) => a - b));
  return mine.body.data;
}

const BUN_SQLITE_VARIABLE_LIMIT = 250_000;

const position = (data: RoleItem[], id: string) => data.findIndex((item) => item.id === id);

describe(`GET /api/v1/roles answers as dev ${DEV_REFERENCE_SHA.slice(0, 7)} did`, () => {
  test('the server scope lists the built-in roles and both custom roles, including the one with no permissions, with the same body as dev', async () => {
    const data = await compareWithDev('/api/v1/roles?scope=server', adminCookie);
    const byId = new Map(data.map((item) => [item.id, item]));
    expect(data.filter((item) => item.builtIn === true).length).toBeGreaterThan(0);
    expect(byId.get(SERVER_FULL)).toMatchObject({
      permissions: ['server.audit.read', 'server.health.read', 'server.users.read'],
      holders: 2,
    });
    expect(byId.get(SERVER_EMPTY)).toMatchObject({ permissions: [], holders: 0 });
    expect(position(data, SERVER_FULL)).toBeLessThan(position(data, SERVER_EMPTY));
  });

  test("the vehicle scope for a library owner lists the built-in roles and the owner's own roles, with the same body as dev", async () => {
    const data = await compareWithDev('/api/v1/roles?scope=vehicle', ownerCookie);
    const byId = new Map(data.map((item) => [item.id, item]));
    expect(data.filter((item) => item.builtIn === true).length).toBeGreaterThan(0);
    expect(byId.get(VEHICLE_OWN)).toMatchObject({
      permissions: ['vehicle.expense.read', 'vehicle.read', 'vehicle.write'],
      holders: 2,
    });
    expect(byId.get(VEHICLE_OWN_EMPTY)).toMatchObject({ permissions: [], holders: 0 });
    expect(byId.has(VEHICLE_FOREIGN)).toBe(false);
    expect(position(data, VEHICLE_OWN)).toBeLessThan(position(data, VEHICLE_OWN_EMPTY));
  });

  test('a caller without the server role manager permission is refused as on dev', async () => {
    const dev = await answer(referenceApp, '/api/v1/roles?scope=server', ownerCookie);
    const mine = await answer(ctx.app, '/api/v1/roles?scope=server', ownerCookie);
    expect(dev.status).toBe(403);
    expect(mine).toEqual(dev);
  });

  test('the list reads every role permission in one statement, so it takes fewer round trips than dev', async () => {
    for (const [path, cookie] of [
      ['/api/v1/roles?scope=server', adminCookie],
      ['/api/v1/roles?scope=vehicle', ownerCookie],
    ] as const) {
      const send = (app: Hono) => async () => app.request(path, { headers: headers(cookie) });
      const listed = (await answer(ctx.app, path, cookie)).body.data.length;
      const dev = await traceRequest(send(referenceApp));
      const mine = await traceRequest(send(ctx.app));
      const devReads = dev.sql.filter(isRolePermissionsRead).length;
      expect(devReads).toBe(listed);
      expect(mine.sql.filter(isRolePermissionsRead)).toHaveLength(1);
      expect(mine.roundTrips).toBe(dev.roundTrips - devReads + 1);
    }
  });
});

describe('permissionsOfRoles', () => {
  test('returns each role its permissions, as permissionsOf does, from one statement', async () => {
    const db = appContext().asyncDb;
    const ids = [SERVER_FULL, SERVER_EMPTY, VEHICLE_OWN, VEHICLE_FOREIGN];
    const { result, statements } = await countStatements(() => permissionsOfRoles(db, ids));
    expect(statements).toBe(1);
    expect([...result.keys()]).toEqual(ids);
    for (const id of ids) {
      const one = await permissionsOf(db, id);
      expect(result.get(id)).toEqual(sorted(one));
    }
    expect(result.get(SERVER_EMPTY)).toEqual([]);
  });

  test.each([MAX_BIND_PARAMS + 1, BUN_SQLITE_VARIABLE_LIMIT + 1])(
    'reads %d ids, past a bind parameter limit, in one statement',
    async (count) => {
      const db = appContext().asyncDb;
      const absent = Array.from({ length: count }, (_, i) => `rl-absent-${i}`);
      const ids = [SERVER_FULL, ...absent, SERVER_EMPTY, VEHICLE_OWN];
      const { result, statements } = await countStatements(() => permissionsOfRoles(db, ids));
      expect(statements).toBe(1);
      expect(result.size).toBe(ids.length);
      expect(result.get(SERVER_FULL)).toEqual(sorted(await permissionsOf(db, SERVER_FULL)));
      expect(result.get(VEHICLE_OWN)).toEqual(sorted(await permissionsOf(db, VEHICLE_OWN)));
      expect(result.get(SERVER_EMPTY)).toEqual([]);
      expect(result.get(absent[count - 1])).toEqual([]);
    }
  );

  test('makes no query for an empty list', async () => {
    const { result, statements } = await countStatements(() =>
      permissionsOfRoles(appContext().asyncDb, [])
    );
    expect(statements).toBe(0);
    expect(result.size).toBe(0);
  });
});
