import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import { permissionOverrides, rolePermissions, roles, users } from '../../../db/schema';
import { errorHandler, optionalAuth } from '../../../middleware';
import { assignServerRole } from '../../../permissions/grants';
import { builtInRoleId } from '../../../permissions/roles';
import { routeGuard } from '../../../permissions/route-guard';
import {
  createTestApp,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import { DEV_REFERENCE_SHA, devRolePermissionRoutes } from './reference/dev-role-permissions';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const OWNER = 'rp-owner';
const ADMIN = 'rp-admin';
const OTHER = 'rp-other';
const BARRED = 'rp-barred';

const SERVER_ROLE = 'rp-server-role';
const SERVER_EMPTY = 'rp-server-empty';
const VEHICLE_OWN = 'rp-vehicle-own';
const VEHICLE_FOREIGN = 'rp-vehicle-foreign';
const BUILT_IN_VIEWER = builtInRoleId('viewer');

const referenceApp = new Hono();
referenceApp.onError(errorHandler);
referenceApp.use('/api/*', optionalAuth);
referenceApp.use('/api/*', routeGuard);
referenceApp.route('/api/v1/roles', devRolePermissionRoutes);

let ctx: TestApp;
const cookies: Record<string, string> = {};

async function seed() {
  const db = appContext().asyncDb;
  await db.insert(users).values([
    { id: ADMIN, email: 'rp-admin@test.invalid', displayName: 'Ada' },
    { id: OTHER, email: 'rp-other@test.invalid', displayName: 'Otto' },
    { id: BARRED, email: 'rp-barred@test.invalid', displayName: 'Bea' },
  ]);
  await assignServerRole(db, ADMIN, 'admin');
  await assignServerRole(db, OTHER, 'member');
  await assignServerRole(db, BARRED, 'member');
  await db.insert(roles).values([
    { id: SERVER_ROLE, scope: 'server', name: 'Support', color: '#4f46e5' },
    { id: SERVER_EMPTY, scope: 'server', name: 'Nobody' },
    { id: VEHICLE_OWN, scope: 'vehicle', name: 'Detailer', ownerUserId: OWNER },
    { id: VEHICLE_FOREIGN, scope: 'vehicle', name: 'Valet', ownerUserId: OTHER },
  ]);
  await db.insert(rolePermissions).values([
    { roleId: SERVER_ROLE, permission: 'server.users.read' },
    { roleId: SERVER_ROLE, permission: 'server.audit.read' },
    { roleId: SERVER_ROLE, permission: 'server.health.read' },
    { roleId: VEHICLE_OWN, permission: 'vehicle.write' },
    { roleId: VEHICLE_OWN, permission: 'vehicle.expense.read' },
    { roleId: VEHICLE_OWN, permission: 'vehicle.read' },
    { roleId: VEHICLE_FOREIGN, permission: 'vehicle.read' },
  ]);
  await db.insert(permissionOverrides).values({
    id: 'rp-deny-library',
    userId: BARRED,
    scope: 'server',
    permission: 'account.roles.manage',
    effect: 'deny',
  });
}

beforeEach(async () => {
  ctx = await createTestApp({ id: OWNER, email: 'rp-owner@test.invalid', displayName: 'Olive' });
  setSystemTime(NOW);
  await seed();
  cookies[OWNER] = ctx.cookie;
  for (const id of [ADMIN, BARRED]) cookies[id] = (await requestAs(ctx, id)).cookie;
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

type Envelope = { success: boolean; data?: { permissions: string[] } } & Record<string, unknown>;

const send = (app: Hono, path: string, cookie: string) => () =>
  app.request(path, { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } });

const withSortedPermissions = (body: Envelope): Envelope =>
  body.data ? { ...body, data: { permissions: [...body.data.permissions].sort() } } : body;

async function answer(app: Hono, path: string, cookie: string) {
  let res: Response | undefined;
  const trace = await traceRequest(async () => {
    res = await send(app, path, cookie)();
    return res.clone() as Response;
  });
  const response = res as Response;
  const body = (await response.json()) as Envelope;
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    body: withSortedPermissions(body),
    trace,
  };
}

async function compareWithDev(roleId: string, caller: string, status: number) {
  const path = `/api/v1/roles/${roleId}/permissions`;
  const dev = await answer(referenceApp, path, cookies[caller] as string);
  const mine = await answer(ctx.app, path, cookies[caller] as string);
  expect(dev.status).toBe(status);
  expect(mine.status).toBe(dev.status);
  expect(mine.contentType).toBe(dev.contentType);
  expect(mine.body).toEqual(dev.body);
  expect(mine.trace.sql).toEqual(dev.trace.sql);
  expect(mine.trace.roundTrips).toBe(dev.trace.roundTrips);
  return mine;
}

describe(`GET /api/v1/roles/:id/permissions answers as dev ${DEV_REFERENCE_SHA.slice(0, 7)} did`, () => {
  test('a server role manager reads a custom server role with the same body, statements and round trips as dev', async () => {
    const mine = await compareWithDev(SERVER_ROLE, ADMIN, 200);
    expect(mine.body.data?.permissions).toEqual([
      'server.audit.read',
      'server.health.read',
      'server.users.read',
    ]);
    expect(mine.trace.roundTrips).toBe(4);
  });

  test('a server role with no permissions reads as an empty list, as on dev', async () => {
    const mine = await compareWithDev(SERVER_EMPTY, ADMIN, 200);
    expect(mine.body.data?.permissions).toEqual([]);
  });

  test('a library owner reads their own vehicle role and a built-in vehicle role as on dev', async () => {
    const own = await compareWithDev(VEHICLE_OWN, OWNER, 200);
    expect(own.body.data?.permissions).toEqual([
      'vehicle.expense.read',
      'vehicle.read',
      'vehicle.write',
    ]);
    const builtIn = await compareWithDev(BUILT_IN_VIEWER, OWNER, 200);
    expect(builtIn.body.data?.permissions).toContain('vehicle.read');
  });

  test('a caller without the server role manager permission gets the same 403 and body as dev', async () => {
    const mine = await compareWithDev(SERVER_ROLE, OWNER, 403);
    expect(
      mine.trace.sql.some((text) =>
        /from "role_permissions" where "role_permissions"\."role_id" = /i.test(text)
      )
    ).toBe(false);
  });

  test("another user's vehicle role is hidden with the same 404 and body as dev", async () => {
    await compareWithDev(VEHICLE_FOREIGN, OWNER, 404);
  });

  test('a caller denied their role library gets the same 403 and body as dev', async () => {
    await compareWithDev(VEHICLE_OWN, BARRED, 403);
  });

  test('a missing role id gets the same 404 and body as dev', async () => {
    await compareWithDev('rp-no-such-role', ADMIN, 404);
    await compareWithDev('rp-no-such-role', OWNER, 404);
  });
});
