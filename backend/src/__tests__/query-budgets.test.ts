import { afterAll, beforeAll, expect, test } from 'bun:test';
import { eq, inArray } from 'drizzle-orm';
import { FakeCollector } from '../api/community/__tests__/fake-collector';
import { COMMUNITY_SCHEMA_VERSION } from '../api/community/aggregator';
import {
  reconcileCollector,
  syncWithCollector,
  useCollectorTransportForTests,
} from '../api/community/collector';
import { clearReceiptDraftCache } from '../api/photos/receipt-draft-cache';
import { setPhotosServiceBuilderForTest } from '../api/photos/receipt-drafts-route';
import { GooglePhotosService } from '../api/providers/services/google-photos-service';
import { setPushSenderForTest, settlePushDeliveries } from '../api/push/push-service';
import { appContext, repos } from '../app-context';
import * as schema from '../db/schema';
import { isPublicRule, ROUTE_PERMISSIONS } from '../permissions/route-map';
import { FakePhotosStore, makeFakePhotosClient } from '../test-helpers/fake-google-photos-client';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  requestAs,
  type TestApp,
} from '../test-helpers/http-client';
import { createInvitee } from '../test-helpers/invitee';
import {
  AUDIT_CARS,
  type AuditData,
  type QueryTrace,
  seedAuditData,
  traceRequest,
} from '../test-helpers/query-trace';
import { type SweepCall, sendSweepCall } from '../test-helpers/route-bodies';
import {
  quietPush,
  sweepConfig,
  sweepRequests,
  TRACED_PUBLIC_KEYS,
  VEHICLE_ID,
} from '../test-helpers/route-sweep';
import type { BackupConfig } from '../types';

type Budget = { sqlite: number; postgres: number; detached: number };

const budgets: {
  expensesPerCar: number;
  margin: number;
  routes: Record<string, Budget>;
} = await Bun.file(`${import.meta.dir}/../../query-budgets.json`).json();

const DB = ON_POSTGRES ? 'postgres' : 'sqlite';
const HOW_TO_FIX =
  'See docs/conventions/QueryPerformance.md. Remove the extra queries, or change the budget in backend/query-budgets.json and say why in the PR.';

const FORM_SAVE: Record<string, (call: SweepCall, plainCarId: string) => SweepCall> = {
  'POST /api/v1/expenses': (call, plainCarId) => ({
    ...call,
    body: {
      ...(call.body as object),
      vehicleId: plainCarId,
      clientId: 'query-budget-form-save',
    },
  }),
  'POST /api/v1/expenses/import': (call, plainCarId) => ({
    ...call,
    body: { csv: importFile(plainCarId, IMPORT_ROWS) },
  }),
};

const IMPORT_ROWS = 20;

interface PreparedCall {
  path: string;
  call: SweepCall;
  userId?: string;
  cold?: boolean;
}

async function createdId(ctx: TestApp, path: string, body: object): Promise<string> {
  const res = await ctx.authed('POST', path, body);
  const parsed = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data.id;
}

async function sharedCarGuest(ctx: TestApp, carId: string): Promise<string> {
  const sharing = await ctx.authed('PUT', `/api/v1/vehicles/${carId}/car-share`, { enabled: true });
  expect(sharing.status).toBe(200);
  return createdId(ctx, `/api/v1/vehicles/${carId}/drivers`, { name: 'Budget guest' });
}

const MONTH_SECONDS = 30 * 86_400;

async function mileageReminder(
  ctx: TestApp,
  carId: string,
  dueOdometer: number,
  type: 'notification' | 'expense',
  trigger: 'mileage' | 'both' = 'mileage'
): Promise<void> {
  const id = `budget-oil-${carId}`;
  const schedule =
    trigger === 'both'
      ? {
          frequency: 'monthly',
          unit: 'month',
          nextDueDate: Math.floor(Date.now() / 1_000) + MONTH_SECONDS,
        }
      : { frequency: 'mileage', unit: null, nextDueDate: null };
  await ctx.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, interval_value, interval_unit,
       trigger_mode, interval_mileage, next_due_odometer, start_date, next_due_date, is_active,
       expense_amount, expense_category)
     VALUES (?, ?, 'Oil change', ?, 'automatic', ?, ?, ?, ?, 5000, ?, 0, ?, TRUE, 8000, 'maintenance')`,
    [
      id,
      ctx.user.id,
      type,
      schedule.frequency,
      schedule.unit && 1,
      schedule.unit,
      trigger,
      dueOdometer,
      schedule.nextDueDate,
    ]
  );
  await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    id,
    carId,
  ]);
}

async function readingPastReminderDue(ctx: TestApp, carId: string): Promise<PreparedCall> {
  const driverId = await sharedCarGuest(ctx, carId);
  const reading = await createdId(ctx, `/api/v1/odometer/${carId}`, {
    odometer: 2_000,
    recordedAt: '2024-06-15T12:00:00.000Z',
  });
  await mileageReminder(ctx, carId, 2_500, 'expense', 'both');
  return { path: `/api/v1/odometer/${reading}`, call: { body: { odometer: 2_600, driverId } } };
}

const TRIP_DAY = '2024-06-20T12:00:00.000Z';

async function tripWithReadingPhoto(ctx: TestApp, carId: string, label: string): Promise<string> {
  const trip = await createdId(ctx, '/api/v1/trips', {
    vehicleId: carId,
    startOdometer: 2_700,
    endOdometer: 2_800,
    purpose: 'business',
    tripDate: TRIP_DAY,
  });
  const linked = (await ctx.sql.get('SELECT id FROM odometer_entries WHERE source_trip_id = ?', [
    trip,
  ])) as { id: string };
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES (?, ?, 'odometer_entry', ?, 'dash.jpg', 'image/jpeg', 4)`,
    [label, ctx.user.id, linked.id]
  );
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES (?, ?, ?, ?, 'active')`,
    [label, label, `${VEHICLE_ID}-photos`, `sweep/${label}.jpg`]
  );
  return trip;
}

async function tripEndOntoReadingPastReminderDue(
  ctx: TestApp,
  carId: string
): Promise<PreparedCall> {
  const driverId = await sharedCarGuest(ctx, carId);
  const trip = await tripWithReadingPhoto(ctx, carId, 'budget-kept-dash');
  await createdId(ctx, `/api/v1/odometer/${carId}`, { odometer: 2_900, recordedAt: TRIP_DAY });
  await mileageReminder(ctx, carId, 2_850, 'expense', 'both');
  return { path: `/api/v1/trips/${trip}`, call: { body: { endOdometer: 2_900, driverId } } };
}

async function tripDeleteWithReadingPhoto(ctx: TestApp, carId: string): Promise<PreparedCall> {
  await createdId(ctx, `/api/v1/odometer/${carId}`, {
    odometer: 2_650,
    recordedAt: '2024-06-18T12:00:00.000Z',
  });
  const trip = await tripWithReadingPhoto(ctx, carId, 'budget-deleted-dash');
  await mileageReminder(ctx, carId, 2_650, 'expense', 'both');
  return { path: `/api/v1/trips/${trip}?keepOdometer=false`, call: {} };
}

async function inflatedPremiumTerm(ctx: TestApp, carIds: string[]): Promise<PreparedCall> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Budget Pacific',
    terms: [
      {
        startDate: '2025-09-30T23:00:00.000Z',
        endDate: '2026-03-31T23:00:00.000Z',
        monthlyCost: 100,
        vehicleCoverage: { vehicleIds: carIds },
      },
    ],
  });
  const body = await json<DataEnvelope<{ id: string; terms: { id: string }[] }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  const termId = body.data.terms[0]?.id;
  const path = `/api/v1/insurance/${body.data.id}/terms/${termId}/premium-check?timeZone=Etc/GMT-13`;
  return { path, call: {} };
}

type Undo = () => unknown;
type OnUndo = (step: Undo) => void;
type Fixture = (ctx: TestApp, data: AuditData, onUndo: OnUndo) => Promise<PreparedCall>;

const realFetch = globalThis.fetch;
const generatedCredential = (): string => crypto.randomUUID();
const RECEIPT_PHOTOS_PROVIDER = 'budget-receipt-photos';
const ALBUM_PAGE = 100;
const receiptAlbum = new FakePhotosStore();
const receiptIds = receiptAlbum.seedSearchablePhotos(
  Array.from({ length: ALBUM_PAGE + 1 }, (_, i) => ({ filename: `receipt-${i}.jpg` })),
  ALBUM_PAGE
);
const NEW_RECEIPT_ID = receiptIds[ALBUM_PAGE] as string;

async function importedReceipts(ctx: TestApp, carId: string, onUndo: OnUndo): Promise<void> {
  const db = appContext().asyncDb;
  const rows = receiptIds.slice(0, ALBUM_PAGE).map((photoId, i) => ({
    id: `budget-imported-receipt-${i}`,
    vehicleId: carId,
    userId: ctx.user.id,
    createdBy: ctx.user.id,
    category: 'misc',
    date: new Date(Date.UTC(2024, 5, 1)),
    expenseAmount: 900,
    clientId: `photos:${photoId}`,
  }));
  onUndo(() =>
    db.delete(schema.expenses).where(
      inArray(
        schema.expenses.id,
        rows.map((row) => row.id)
      )
    )
  );
  await db.insert(schema.expenses).values(rows);
}

async function receiptOnSecondAlbumPage(
  ctx: TestApp,
  carId: string,
  onUndo: OnUndo
): Promise<PreparedCall> {
  const db = appContext().asyncDb;
  await importedReceipts(ctx, carId, onUndo);
  onUndo(() =>
    db.delete(schema.userProviders).where(eq(schema.userProviders.id, RECEIPT_PHOTOS_PROVIDER))
  );
  await db.insert(schema.userProviders).values({
    id: RECEIPT_PHOTOS_PROVIDER,
    userId: ctx.user.id,
    domain: 'storage',
    providerType: 'google-photos',
    displayName: 'Budget photos',
    credentials: '',
    config: { albumId: 'album-vroom' },
    status: 'active',
  });
  const vlmId = await createdId(ctx, '/api/v1/providers', {
    domain: 'vlm',
    providerType: 'openai-compatible',
    displayName: 'Budget VLM',
    credentials: { apiKey: generatedCredential() },
    config: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
  });
  onUndo(() => db.delete(schema.userProviders).where(eq(schema.userProviders.id, vlmId)));
  onUndo(() => setPhotosServiceBuilderForTest(null));
  setPhotosServiceBuilderForTest(
    () =>
      new GooglePhotosService(
        generatedCredential(),
        makeFakePhotosClient(receiptAlbum),
        'album-vroom'
      )
  );
  onUndo(clearReceiptDraftCache);
  clearReceiptDraftCache();
  onUndo(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '{"amount": 9}' } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
  return { path: '/api/v1/photos/receipt-drafts', call: {} };
}

const COMMUNITY_FILLS = 6;
const CIVIC_BUCKET = 'efficiency|honda-civic|2019|gas';
const GLOBAL_OWNERS = 340;
const COLLECTOR_URL = 'https://stats.example.org';

async function localCommunityMember(ctx: TestApp, carId: string, onUndo: OnUndo): Promise<void> {
  const db = appContext().asyncDb;
  const now = Date.now();
  const before = await repos().preferences.getOrCreate(ctx.user.id);
  onUndo(() =>
    db
      .update(schema.userPreferences)
      .set({
        communityStatsOptIn: before.communityStatsOptIn,
        communityStatsConsentedAt: before.communityStatsConsentedAt,
      })
      .where(eq(schema.userPreferences.userId, ctx.user.id))
  );
  await db
    .update(schema.userPreferences)
    .set({ communityStatsOptIn: true, communityStatsConsentedAt: new Date(now - DAY_MS) })
    .where(eq(schema.userPreferences.userId, ctx.user.id));
  onUndo(() =>
    db.delete(schema.communityRefreshes).where(eq(schema.communityRefreshes.scope, 'local'))
  );
  await db.insert(schema.communityRefreshes).values({ scope: 'local', refreshedAt: new Date(now) });
  onUndo(() =>
    db.update(schema.vehicles).set({ catalogModelId: null }).where(eq(schema.vehicles.id, carId))
  );
  await db
    .update(schema.vehicles)
    .set({ catalogModelId: 'honda-civic' })
    .where(eq(schema.vehicles.id, carId));
  const fills = Array.from({ length: COMMUNITY_FILLS }, (_, i) => ({
    id: `budget-community-${i}`,
    vehicleId: carId,
    userId: ctx.user.id,
    createdBy: ctx.user.id,
    category: 'fuel',
    date: new Date(now - (COMMUNITY_FILLS - i) * 20 * DAY_MS),
    mileage: 10_000 + i * 300,
    expenseAmount: 4000,
    volume: 10,
    fuelType: '87 (Regular)',
  }));
  onUndo(() =>
    db.delete(schema.expenses).where(
      inArray(
        schema.expenses.id,
        fills.map((fill) => fill.id)
      )
    )
  );
  await db.insert(schema.expenses).values(fills);
}

async function sharingWithCollector(ctx: TestApp, onUndo: OnUndo): Promise<void> {
  const collector = new FakeCollector(COLLECTOR_URL);
  collector.statsEtag = `"budget-${crypto.randomUUID()}"`;
  collector.statsBody = JSON.stringify({
    v: 1,
    schemaVersion: COMMUNITY_SCHEMA_VERSION,
    generatedAt: new Date(Date.now() - 3_600_000).toISOString(),
    instances: 6,
    buckets: [{ k: CIVIC_BUCKET, u: 'km_per_l', m: 14, n: GLOBAL_OWNERS, i: 6 }],
  });
  onUndo(() => useCollectorTransportForTests(null));
  useCollectorTransportForTests(collector.transport);
  onUndo(async () => {
    await ctx.authed('PUT', '/api/v1/admin/server-settings', {
      communityCollector: false,
      communityCollectorUrl: null,
    });
    await reconcileCollector();
  });
  const res = await ctx.authed('PUT', '/api/v1/admin/server-settings', {
    communityCollectorUrl: COLLECTOR_URL,
    communityCollector: true,
  });
  expect(res.status, await res.clone().text()).toBe(200);
  await syncWithCollector();
}

async function memberSeeingCollectorStats(
  ctx: TestApp,
  carId: string,
  onUndo: OnUndo
): Promise<PreparedCall> {
  await localCommunityMember(ctx, carId, onUndo);
  await sharingWithCollector(ctx, onUndo);
  return { path: `/api/v1/community/compare?vehicleId=${carId}`, call: {}, cold: true };
}

const SECOND_BACKUP_STORE = 'budget-second-backup-store';

async function zipBackupsOnTwoStores(ctx: TestApp, onUndo: OnUndo): Promise<PreparedCall> {
  const db = appContext().asyncDb;
  const before = await repos().preferences.getOrCreate(ctx.user.id);
  onUndo(() =>
    db.delete(schema.userProviders).where(eq(schema.userProviders.id, SECOND_BACKUP_STORE))
  );
  await db.insert(schema.userProviders).values({
    id: SECOND_BACKUP_STORE,
    userId: ctx.user.id,
    domain: 'storage',
    providerType: 'fake',
    displayName: 'Budget second store',
    credentials: '',
    status: 'active',
  });
  const zipBackup = {
    enabled: true,
    folderPath: '/VROOM',
    retentionCount: 5,
    lastBackupAt: '2024-06-01T00:00:00.000Z',
  };
  const backupConfig: BackupConfig = {
    providers: { [`${VEHICLE_ID}-photos`]: zipBackup, [SECOND_BACKUP_STORE]: zipBackup },
  };
  onUndo(() =>
    db
      .update(schema.userPreferences)
      .set({ backupConfig: before.backupConfig })
      .where(eq(schema.userPreferences.userId, ctx.user.id))
  );
  await db
    .update(schema.userPreferences)
    .set({ backupConfig })
    .where(eq(schema.userPreferences.userId, ctx.user.id));
  return { path: '/api/v1/sync/backups/providers', call: {} };
}

async function firstRestoreLookup(ctx: TestApp, onUndo: OnUndo): Promise<PreparedCall> {
  const fresh = await createInvitee(ctx, 'budget-first-restore');
  onUndo(() => appContext().asyncDb.delete(schema.users).where(eq(schema.users.id, fresh.id)));
  return { path: '/api/v1/sync/restore/providers', call: {}, userId: fresh.id, cold: true };
}

async function secondCustomRole(ctx: TestApp, onUndo: OnUndo): Promise<PreparedCall> {
  const roleId = await createdId(ctx, '/api/v1/roles', {
    scope: 'vehicle',
    name: 'Budget detailer',
    permissions: [],
  });
  onUndo(() => appContext().asyncDb.delete(schema.roles).where(eq(schema.roles.id, roleId)));
  return { path: '/api/v1/roles?scope=vehicle', call: {} };
}

const RECEIPT_DRAFTS = 'GET /api/v1/photos/receipt-drafts';
const COMMUNITY_COMPARE = 'GET /api/v1/community/compare';
const ALL_BACKUPS = 'GET /api/v1/sync/backups/providers';
const RESTORE_PROVIDERS = 'GET /api/v1/sync/restore/providers';
const ROLE_LIBRARY = 'GET /api/v1/roles';

const WORST_PATH: Record<string, Fixture> = {
  'GET /api/v1/insurance/:id/terms/:termId/premium-check': (ctx, data) =>
    inflatedPremiumTerm(ctx, data.vehicleIds.slice(0, 2)),
  'PUT /api/v1/odometer/:id': (ctx, data) =>
    readingPastReminderDue(ctx, data.vehicleIds[1] as string),
  'PUT /api/v1/trips/:id': (ctx, data) =>
    tripEndOntoReadingPastReminderDue(ctx, data.vehicleIds[2] as string),
  'DELETE /api/v1/trips/:id': (ctx, data) =>
    tripDeleteWithReadingPhoto(ctx, data.vehicleIds[3] as string),
  [RECEIPT_DRAFTS]: (ctx, data, onUndo) =>
    receiptOnSecondAlbumPage(ctx, data.vehicleIds[4] as string, onUndo),
  [COMMUNITY_COMPARE]: (ctx, data, onUndo) =>
    memberSeeingCollectorStats(ctx, data.vehicleIds[1] as string, onUndo),
  [ALL_BACKUPS]: (ctx, _data, onUndo) => zipBackupsOnTwoStores(ctx, onUndo),
  [RESTORE_PROVIDERS]: (ctx, _data, onUndo) => firstRestoreLookup(ctx, onUndo),
  [ROLE_LIBRARY]: (ctx, _data, onUndo) => secondCustomRole(ctx, onUndo),
};

function importFile(carId: string, rows: number): string {
  const lines = Array.from(
    { length: rows },
    (_, i) => `2024-06-${String(i + 1).padStart(2, '0')},${carId},misc,${10 + i}`
  );
  return ['date,vehicle,category,amount', ...lines].join('\n');
}

const MEMBER_SAVE = 'POST /api/v1/expenses (car-share member)';
const CURRENCY_CHANGE = 'PUT /api/v1/settings (currency change)';
const LANDING = 'GET /api/v1/analytics/query';
const LANDING_CHART = `${LANDING} (landing chart)`;
const LANDING_PARAMS = '&compare=prevPeriod&annotations=services,trips';

const [CALENDAR_FEED] = TRACED_PUBLIC_KEYS;
const FEED_OPTIONS = { vehicleNames: true, amounts: true };
const FEED_EVENT_TITLES = ['Reminder: Budget oil change', 'Insurance renews: Budget Mutual'];
const DAY_MS = 86_400_000;

async function seedFeedEvents(ctx: TestApp, vehicleId: string): Promise<void> {
  const db = appContext().asyncDb;
  const soon = new Date(Date.now() + 30 * DAY_MS);
  const [reminder] = await db
    .insert(schema.reminders)
    .values({
      userId: ctx.user.id,
      name: 'Budget oil change',
      type: 'notification',
      frequency: 'monthly',
      startDate: new Date(),
      nextDueDate: soon,
    })
    .returning();
  await db
    .insert(schema.reminderVehicles)
    .values({ reminderId: reminder?.id as string, vehicleId });
  const [policy] = await db
    .insert(schema.insurancePolicies)
    .values({ userId: ctx.user.id, company: 'Budget Mutual' })
    .returning();
  const [term] = await db
    .insert(schema.insuranceTerms)
    .values({ policyId: policy?.id as string, startDate: new Date(), endDate: soon })
    .returning();
  await db.insert(schema.insuranceTermVehicles).values({ termId: term?.id as string, vehicleId });
}

let feedBody = '';

async function traceCalendarFeed(ctx: TestApp, vehicleId: string): Promise<QueryTrace> {
  await seedFeedEvents(ctx, vehicleId);
  const created = await ctx.authed('POST', '/api/v1/calendar/feed', { options: FEED_OPTIONS });
  expect(created.status).toBe(201);
  const { path } = (await json<DataEnvelope<{ path: string }>>(created)).data;
  const fetchFeed = () => ctx.anon('GET', `/api/v1${path}`);
  feedBody = await (await fetchFeed()).text();
  return await traceRequest(fetchFeed, true);
}

const traces: Record<string, QueryTrace> = {};
const tracedBodies: Record<string, Promise<string>> = {};

async function traceSweptRoute(
  ctx: TestApp,
  data: AuditData,
  [key, method, path]: [string, string, string],
  swapped: SweepCall
): Promise<void> {
  const undo: Undo[] = [];
  try {
    const worst = await WORST_PATH[key]?.(ctx, data, (step) => undo.unshift(step));
    const { cookie } = await requestAs(ctx, worst?.userId ?? ctx.user.id);
    await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
    traces[key] = await traceRequest(
      async () => {
        const res = await sendSweepCall(
          ctx.app,
          cookie,
          method,
          worst?.path ?? path,
          worst?.call ?? swapped
        );
        if (worst) tracedBodies[key] = res.clone().text();
        return res;
      },
      method === 'GET' && !worst?.cold
    );
  } finally {
    for (const step of undo) await step();
  }
}

beforeAll(async () => {
  sweepConfig(true);
  setPushSenderForTest(quietPush);
  const ctx = await createTestApp();
  const data = await seedAuditData(ctx, budgets.expensesPerCar);
  expect(data.expenses).toBe(AUDIT_CARS * budgets.expensesPerCar);
  const sweep = sweepRequests(data.members.editor.id);
  const formSave = sweep.find(([key]) => FORM_SAVE[key])?.[3] ?? {};
  const member = await requestAs(ctx, data.members.editor.id);
  const memberSave = {
    ...formSave,
    body: { ...(formSave.body as object), vehicleId: data.sharedId, clientId: 'member-form-save' },
  };
  await traceRequest(
    () => sendSweepCall(ctx.app, member.cookie, 'GET', '/api/v1/auth/me', {}),
    false
  );
  traces[MEMBER_SAVE] = await traceRequest(
    () => sendSweepCall(ctx.app, member.cookie, 'POST', '/api/v1/expenses', memberSave),
    false
  );
  for (const [key, method, path, swept] of sweep) {
    if (!budgets.routes[key]) continue;
    const swapped = FORM_SAVE[key]?.(swept ?? {}, data.vehicleIds[1] as string) ?? swept ?? {};
    await traceSweptRoute(ctx, data, [key, method, path], swapped);
    if (key !== LANDING) continue;
    const { cookie } = await requestAs(ctx, ctx.user.id);
    await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
    traces[LANDING_CHART] = await traceRequest(
      () => sendSweepCall(ctx.app, cookie, method, `${path}${LANDING_PARAMS}`, swapped),
      true
    );
  }
  const { cookie } = await requestAs(ctx, ctx.user.id);
  await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
  traces[CURRENCY_CHANGE] = await traceRequest(
    () =>
      sendSweepCall(ctx.app, cookie, 'PUT', '/api/v1/settings', { body: { currencyUnit: 'BHD' } }),
    false
  );
  traces[CALENDAR_FEED] = await traceCalendarFeed(ctx, data.vehicleIds[1] as string);
  await settlePushDeliveries();
}, 120_000);

afterAll(() => {
  globalThis.fetch = realFetch;
  setPhotosServiceBuilderForTest(null);
  useCollectorTransportForTests(null);
  setPushSenderForTest(null);
  sweepConfig(false);
});

test('every budget names a traced route in ROUTE_PERMISSIONS', () => {
  const unknown = Object.keys(budgets.routes).filter((key) => !traces[key]);
  expect(unknown, 'these budget keys are not traced routes').toEqual([]);
});

test('every trace has a budget', () => {
  const unbudgeted = Object.keys(traces).filter((key) => !budgets.routes[key]);
  expect(unbudgeted, 'add a budget in backend/query-budgets.json for these traces').toEqual([]);
});

test('every listed public route is traced', () => {
  const untraced = TRACED_PUBLIC_KEYS.filter((key) => !traces[key]);
  expect(untraced).toEqual([]);
});

test('every traced public route is listed in TRACED_PUBLIC_KEYS', () => {
  const listed = new Set<string>(TRACED_PUBLIC_KEYS);
  const unlisted = Object.keys(traces).filter((key) => {
    const rule = ROUTE_PERMISSIONS[key];
    return rule && isPublicRule(rule) && !listed.has(key);
  });
  expect(unlisted, 'add these to TRACED_PUBLIC_KEYS in test-helpers/route-sweep.ts').toEqual([]);
});

test('the public calendar feed is traced with every event kind in it', () => {
  expect(traces[CALENDAR_FEED]?.status).toBe(200);
  for (const title of FEED_EVENT_TITLES) expect(feedBody).toContain(title);
});

async function tracedData<T>(key: string): Promise<T> {
  expect(traces[key]?.status).toBe(200);
  const body = (await tracedBodies[key]) ?? '{}';
  return (JSON.parse(body) as DataEnvelope<T>).data;
}

const tracedStatements = (key: string, pattern: RegExp) =>
  (traces[key]?.sql ?? []).filter((text) => pattern.test(text));

test('receipt drafts are traced past a full album page of imported receipts', async () => {
  const { drafts } = await tracedData<{ drafts: { photoId: string }[] }>(RECEIPT_DRAFTS);
  expect(drafts.map((draft) => draft.photoId)).toEqual([NEW_RECEIPT_ID]);
});

test('community compare is traced reading the stored collector stats on a cold cache', async () => {
  const { metrics } = await tracedData<{ metrics: { metric: string; global?: { n: number } }[] }>(
    COMMUNITY_COMPARE
  );
  expect(metrics.find((m) => m.metric === 'efficiency')?.global?.n).toBe(GLOBAL_OWNERS);
  expect(tracedStatements(COMMUNITY_COMPARE, /"stats_body"/)).toHaveLength(1);
});

test('all backups are traced listing two backup destinations', async () => {
  const lists = await tracedData<{ providerId: string; error?: string }[]>(ALL_BACKUPS);
  expect(lists.map((list) => list.providerId).sort()).toEqual(
    [`${VEHICLE_ID}-photos`, SECOND_BACKUP_STORE].sort()
  );
  expect(lists.map((list) => list.error)).toEqual([undefined, undefined]);
});

test('restore providers are traced on the first lookup by an account without preferences', async () => {
  expect(await tracedData<unknown[]>(RESTORE_PROVIDERS)).toEqual([]);
  expect(tracedStatements(RESTORE_PROVIDERS, /^insert into "user_preferences"/i)).toHaveLength(1);
});

test('the role library is traced with two custom roles', async () => {
  const roles = await tracedData<{ name: string; builtIn: boolean }[]>(ROLE_LIBRARY);
  const custom = roles.filter((role) => !role.builtIn).map((role) => role.name);
  expect(custom.sort()).toEqual(['Budget detailer', 'Sweep']);
});

function mostRepeated(sql: string[]): string {
  const times = new Map<string, number>();
  for (const text of sql) times.set(text, (times.get(text) ?? 0) + 1);
  const lines = [...times]
    .filter(([, n]) => n > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([text, n]) => `\n    ${n}x ${text.slice(0, 120)}`);
  return lines.length > 0 ? ` Most repeated:${lines.join('')}` : '';
}

function overOrUnder(
  what: string,
  actual: number,
  limit: number,
  field: string,
  sql: string[]
): string | null {
  if (actual > limit) return `${what}: ${actual}, budget ${limit}.${mostRepeated(sql)}`;
  if (actual < limit - budgets.margin) {
    return `${what}: ${actual}, budget ${limit}. It got faster: lower "${field}" to ${actual + budgets.margin}.`;
  }
  return null;
}

test('key routes stay within their database round-trip budgets', () => {
  const problems: string[] = [];
  for (const [key, budget] of Object.entries(budgets.routes)) {
    const trace = traces[key];
    if (!trace) continue;
    if (trace.status >= 400) {
      problems.push(`${key}: status ${trace.status}; a budget must measure the success path`);
      continue;
    }
    const response = overOrUnder(
      `${key}: round trips before the response on ${DB}`,
      trace.roundTrips,
      budget[DB],
      DB,
      trace.sql
    );
    const detached = overOrUnder(
      `${key}: detached round trips after the response on ${DB}`,
      trace.detached,
      budget.detached,
      'detached',
      trace.detachedSql
    );
    for (const line of [response, detached]) if (line) problems.push(line);
  }
  if (problems.length > 0) console.error(`${problems.join('\n')}\n${HOW_TO_FIX}`);
  expect(problems, HOW_TO_FIX).toEqual([]);
});
