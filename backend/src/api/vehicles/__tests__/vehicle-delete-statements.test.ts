import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { expenses, odometerEntries, userProviders } from '../../../db/schema';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { devApp, REFERENCE_SHA } from './reference/vehicle-delete-fallback';

const NOW = new Date('2025-06-15T12:00:00.000Z');
const DOOMED = 'car-doomed';
const KEPT = 'car-kept';
const OWNER = { id: 'delete-parity-owner', email: 'owner@parity.test', displayName: 'Owner' };
const PROVIDER = 'prov-fake';
const SPLIT_GROUP = 'grp-doomed-kept';
const INSERT_CHUNK = 250;
const SMALL_CAR = 200;
const LARGE_CAR = 2000;
const PARITY_CAR = 1100;
const DELETE_PATH = `/api/v1/vehicles/${DOOMED}`;
const SNAPSHOT_TABLES = [
  'vehicles',
  'expenses',
  'odometer_entries',
  'photos',
  'photo_refs',
  'reminders',
] as const;

let open: TestApp | null = null;
const processZone = process.env.TZ;

const loadAppModulesAtRealTime = () => import('../../../app');
beforeAll(loadAppModulesAtRealTime);

beforeEach(() => {
  process.env.TZ = 'UTC';
  setSystemTime(NOW);
});

afterEach(() => {
  open?.close();
  open = null;
  setSystemTime();
  if (processZone === undefined) delete process.env.TZ;
  else process.env.TZ = processZone;
});

async function openApp(): Promise<TestApp> {
  open?.close();
  open = await createTestApp(OWNER);
  return open;
}

const expenseId = (vehicleId: string, i: number) => `${vehicleId}-e${i}`;
const odometerId = (vehicleId: string, i: number) => `${vehicleId}-o${i}`;

async function seedRecords(ctx: TestApp, vehicleId: string, expenseCount: number): Promise<void> {
  await seedCar(ctx, vehicleId);
  const db = appContext().asyncDb;
  const rows = Array.from({ length: expenseCount }, (_, i) => ({
    id: expenseId(vehicleId, i),
    vehicleId,
    userId: ctx.user.id,
    createdBy: ctx.user.id,
    category: 'misc',
    date: new Date(Date.UTC(2024, 0, 1) + i * 60_000),
    expenseAmount: 1000 + i,
  }));
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await db.insert(expenses).values(rows.slice(i, i + INSERT_CHUNK));
  }
  await db.insert(odometerEntries).values(
    [0, 1, 2].map((i) => ({
      id: odometerId(vehicleId, i),
      vehicleId,
      userId: ctx.user.id,
      createdBy: ctx.user.id,
      odometer: 1000 + i,
      recordedAt: new Date(Date.UTC(2024, 5, 1 + i)),
    }))
  );
}

async function seedSplitGroup(ctx: TestApp): Promise<void> {
  await appContext()
    .asyncDb.insert(expenses)
    .values(
      [DOOMED, KEPT].map((vehicleId, i) => ({
        id: `${vehicleId}-split`,
        vehicleId,
        userId: ctx.user.id,
        createdBy: ctx.user.id,
        category: 'maintenance',
        date: new Date(Date.UTC(2024, 2, 1)),
        expenseAmount: 1000 * (i + 1),
        groupId: SPLIT_GROUP,
        groupTotal: 3000,
        splitMethod: 'absolute' as const,
        updatedAt: new Date(Date.UTC(2025, 0, 1, 0, 0, i)),
      }))
    );
}

async function seedReminder(ctx: TestApp, id: string, vehicleIds: string[]): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO reminders
       (id, user_id, name, type, action_mode, frequency, trigger_mode, start_date, next_due_date,
        is_active, expense_category, expense_amount, expense_split_config)
     VALUES (?, ?, 'Monthly wash', 'expense', 'automatic', 'monthly', 'time', 0, 0, TRUE, 'misc', 60,
        ?)`,
    [id, ctx.user.id, JSON.stringify({ method: 'even', vehicleIds: [DOOMED, KEPT] })]
  );
  for (const vehicleId of vehicleIds) {
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      id,
      vehicleId,
    ]);
  }
}

async function attachPhoto(
  ctx: TestApp,
  entityType: string,
  entityId: string,
  id: string,
  status = 'active'
): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES (?, ?, ?, ?, 'p.jpg', 'image/jpeg', 1024)`,
    [id, ctx.user.id, entityType, entityId]
  );
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES (?, ?, ?, ?, ?)`,
    [`${id}-ref`, id, PROVIDER, `photos/${id}.jpg`, status]
  );
}

async function attachCarPhotos(ctx: TestApp, vehicleId: string, expenseCount: number) {
  await attachPhoto(ctx, 'vehicle', vehicleId, `${vehicleId}-v0`);
  await attachPhoto(ctx, 'vehicle', vehicleId, `${vehicleId}-v1`, 'pending');
  for (const i of [0, 1, expenseCount - 1]) {
    await attachPhoto(ctx, 'expense', expenseId(vehicleId, i), `${vehicleId}-pe${i}`);
  }
  await attachPhoto(ctx, 'odometer_entry', odometerId(vehicleId, 1), `${vehicleId}-po1`);
}

type CarFixture = 'exact expense count' | 'with split group';

async function seedGarage(ctx: TestApp, expenseCount: number, fixture: CarFixture): Promise<void> {
  await appContext().asyncDb.insert(userProviders).values({
    id: PROVIDER,
    userId: ctx.user.id,
    domain: 'storage',
    providerType: 'fake',
    displayName: 'Fake',
    credentials: 'unused',
  });
  await seedRecords(ctx, DOOMED, expenseCount);
  await seedRecords(ctx, KEPT, 3);
  if (fixture === 'with split group') await seedSplitGroup(ctx);
  await seedReminder(ctx, 'rm-both', [DOOMED, KEPT]);
  await seedReminder(ctx, 'rm-doomed', [DOOMED]);
  await attachCarPhotos(ctx, DOOMED, expenseCount);
  await attachCarPhotos(ctx, KEPT, 3);
  await attachPhoto(ctx, 'odometer_entry', expenseId(DOOMED, 0), 'wrong-type-for-doomed-id');
  await attachPhoto(ctx, 'vehicle', expenseId(DOOMED, 1), 'vehicle-type-for-doomed-expense');
}

async function snapshot(ctx: TestApp): Promise<Record<string, unknown[]>> {
  const tables: Record<string, unknown[]> = {};
  for (const table of SNAPSHOT_TABLES) {
    tables[table] = await ctx.sql.all(`SELECT * FROM ${table} ORDER BY id`);
  }
  tables.reminder_vehicles = await ctx.sql.all(
    'SELECT * FROM reminder_vehicles ORDER BY reminder_id, vehicle_id'
  );
  return tables;
}

type Path = 'engine default' | 'forced fallback';

async function deleteAndObserve(app: 'dev' | 'new', path: Path) {
  const ctx = await openApp();
  await seedGarage(ctx, PARITY_CAR, 'with split group');
  const deletedFiles: string[] = [];
  const create = spyOn(getStorageProviderRegistry(), 'createProviderInstance').mockImplementation(
    async () =>
      ({
        type: 'fake',
        delete: async (ref: unknown) => {
          deletedFiles.push(JSON.stringify(ref));
        },
      }) as never
  );
  const oneStatement =
    path === 'forced fallback'
      ? spyOn(repos().vehicles, 'deleteInOneStatement').mockResolvedValue(null)
      : null;
  try {
    const res =
      app === 'dev'
        ? await devApp.request(DELETE_PATH, {
            method: 'DELETE',
            headers: { Cookie: ctx.cookie, 'Sec-Fetch-Site': 'same-origin' },
          })
        : await ctx.authed('DELETE', DELETE_PATH);
    return {
      status: res.status,
      body: await res.json(),
      deletedFiles: deletedFiles.sort(),
      tables: await snapshot(ctx),
    };
  } finally {
    create.mockRestore();
    oneStatement?.mockRestore();
  }
}

async function traceCarDelete(expenseCount: number) {
  const ctx = await openApp();
  await seedGarage(ctx, expenseCount, 'exact expense count');
  const onCar = await ctx.sql.all('SELECT id FROM expenses WHERE vehicle_id = ?', [DOOMED]);
  const trace = await traceRequest(() => ctx.authed('DELETE', DELETE_PATH), false);
  return { ...trace, expensesOnCar: onCar.length };
}

const ALL_EXPENSE_COLUMNS = /^select .*"expense_amount".* from "expenses"/i;
const CAR_ID_SUBQUERY = (table: string) =>
  new RegExp(`\\(select "id" from "${table}" where "${table}"\\."vehicle_id" = (\\?|\\$\\d+)\\)`);
const PHOTO_REFS_LOOKUP =
  /^select .* from "photo_refs" where "photo_refs"\."photo_id" in \(select/i;
const PHOTOS_DELETE = /^delete from "photos" where/i;
const VEHICLE_DELETE = /^delete from "vehicles" where/i;

const TRANSACTION_BOUNDARY = /^(begin|commit|rollback)\b/i;

function openTransactionAt(sql: string[], index: number) {
  const boundaries = sql.flatMap((text, i) => (TRANSACTION_BOUNDARY.test(text) ? [i] : []));
  const begin = boundaries.filter((i) => i < index).at(-1) ?? -1;
  const end = boundaries.find((i) => i > index) ?? -1;
  return { begin, opener: sql[begin] ?? '', end, closer: sql[end] ?? '' };
}

describe('DELETE /api/v1/vehicles/:id statement count', () => {
  test(
    'is the same at 200 and 2,000 expenses on the car and never reads full expense rows',
    async () => {
      const small = await traceCarDelete(SMALL_CAR);
      const large = await traceCarDelete(LARGE_CAR);
      expect([small.expensesOnCar, large.expensesOnCar]).toEqual([SMALL_CAR, LARGE_CAR]);
      expect([small.status, large.status]).toEqual([200, 200]);
      expect(large.statements, JSON.stringify(large.repeated)).toBe(small.statements);
      expect(large.roundTrips).toBe(small.roundTrips);
      expect(large.sql.filter((text) => ALL_EXPENSE_COLUMNS.test(text))).toEqual([]);
    },
    SETUP_TIMEOUT_MS * 2
  );
});

describe('expense ids by vehicle', () => {
  test(
    'come from an id-only select and are every expense on the car',
    async () => {
      const ctx = await openApp();
      await seedRecords(ctx, DOOMED, 3);
      await seedRecords(ctx, KEPT, 2);
      let ids: string[] = [];
      const { sql } = await traceRequest(async () => {
        ids = await repos().expenses.findIdsByVehicleId(DOOMED);
        return new Response(null);
      }, false);
      expect(ids.sort()).toEqual([0, 1, 2].map((i) => expenseId(DOOMED, i)));
      expect(sql).toHaveLength(1);
      expect(sql[0]).toMatch(/^select "id" from "expenses" where/i);
    },
    SETUP_TIMEOUT_MS
  );
});

describe.skipIf(ON_POSTGRES)('the SQLite fallback of DELETE /api/v1/vehicles/:id', () => {
  test(
    'looks up and deletes the car photos by id-only subqueries inside the vehicle delete transaction',
    async () => {
      const { status, sql } = await traceCarDelete(SMALL_CAR);
      expect(status).toBe(200);
      const lookups = sql.filter((text) => PHOTO_REFS_LOOKUP.test(text));
      const deletes = sql.filter((text) => PHOTOS_DELETE.test(text));
      expect([lookups.length, deletes.length]).toEqual([1, 1]);
      for (const statement of [...lookups, ...deletes]) {
        expect(statement).toMatch(CAR_ID_SUBQUERY('expenses'));
        expect(statement).toMatch(CAR_ID_SUBQUERY('odometer_entries'));
      }
      const vehicleDelete = sql.findIndex((text) => VEHICLE_DELETE.test(text));
      const transaction = openTransactionAt(sql, vehicleDelete);
      expect(transaction.opener).toMatch(/^begin immediate\b/i);
      expect(transaction.closer).toMatch(/^commit\b/i);
      for (const photoStatement of [PHOTO_REFS_LOOKUP, PHOTOS_DELETE]) {
        const index = sql.findIndex((text) => photoStatement.test(text));
        expect(index).toBeLessThan(vehicleDelete);
        expect(openTransactionAt(sql, index)).toEqual(transaction);
      }
    },
    SETUP_TIMEOUT_MS
  );
});

describe(`car delete matches dev (${REFERENCE_SHA.slice(0, 7)}) in response, rows and files`, () => {
  for (const path of ['engine default', 'forced fallback'] as const) {
    test(
      `on the ${path} path`,
      async () => {
        const dev = await deleteAndObserve('dev', path);
        const route = await deleteAndObserve('new', path);
        expect(route).toEqual(dev);
        expect(dev.status).toBe(200);
        expect(dev.body).toEqual({ success: true, message: 'Vehicle deleted successfully' });
        expect(dev.tables.vehicles?.map((row) => (row as { id: string }).id)).toEqual([KEPT]);
        const photoIds = dev.tables.photos?.map((row) => (row as { id: string }).id);
        expect(photoIds).toContain('wrong-type-for-doomed-id');
        expect(photoIds).toContain('vehicle-type-for-doomed-expense');
        expect(dev.deletedFiles).toHaveLength(5);
        const keptLeg = dev.tables.expenses?.find(
          (row) => (row as { id: string }).id === `${KEPT}-split`
        ) as { group_total: number } | undefined;
        expect(Number(keptLeg?.group_total)).toBe(2000);
        const doomedOnly = dev.tables.reminders?.find(
          (row) => (row as { id: string }).id === 'rm-doomed'
        ) as { is_active: unknown } | undefined;
        expect(Boolean(doomedOnly?.is_active)).toBe(false);
      },
      SETUP_TIMEOUT_MS * 2
    );
  }
});
