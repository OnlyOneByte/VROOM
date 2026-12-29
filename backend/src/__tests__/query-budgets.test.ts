import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import {
  answerTurn,
  callTurn,
  stubScript,
} from '../api/assistant/__tests__/assistant-test-helpers';
import { googleAuthProvider, googleStorageClient } from '../api/auth/providers/google';
import { sessionHandleOf, storedSessionId } from '../api/auth/session-id';
import { SESSION_COOKIE_NAME } from '../api/auth/session-store';
import { COMMUNITY_SCHEMA_VERSION, publishedCount } from '../api/community/aggregator';
import { clearReceiptDraftCache } from '../api/photos/receipt-draft-cache';
import { setPhotosServiceBuilderForTest } from '../api/photos/receipt-drafts-route';
import { getStorageProviderRegistry } from '../api/providers/domains/storage/registry';
import { GooglePhotosService } from '../api/providers/services/google-photos-service';
import { setPushSenderForTest, settlePushDeliveries } from '../api/push/push-service';
import { seedStorageDestinations } from '../api/sync/__tests__/money-lock-fixtures';
import { activityTracker } from '../api/sync/activity-tracker';
import { finishedRestoreJobForTests } from '../api/sync/restore-jobs';
import {
  dropAllRestoreUploadsForTests,
  openCompletedRestoreUploadForTests,
} from '../api/sync/restore-uploads';
import { appContext } from '../app-context';
import { CONFIG } from '../config';
import * as schema from '../db/schema';
import { activityChecksSettled } from '../middleware/activity';
import { assignServerRole, ROLE_MANAGE_PERMISSION } from '../permissions/grants';
import { roleManageGrantOf } from '../permissions/role-managers';
import { builtInRoleId } from '../permissions/roles';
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
import { createInvitee, type Invitee } from '../test-helpers/invitee';
import { seedCar } from '../test-helpers/members';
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
import { ZipArchive } from '../test-helpers/zip-archive';
import type { ProviderBackupSettings } from '../types';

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
  path?: string | (() => string);
  call: SweepCall;
  raw?: Uint8Array;
  cookie?: string;
  ready?: () => Promise<void>;
  check?: (res: Response) => Promise<void>;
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

const DELETION_CONFIRM: SweepCall = { body: { confirm: 'DELETE' } };

async function budgetAdmins(ctx: TestApp): Promise<[Invitee, Invitee]> {
  const delegate = await createInvitee(ctx, 'budget-a-delegate');
  await ctx.sql.run(
    "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('budget-delegate', ?, 'server', NULL, ?, 'allow')",
    [delegate.id, ROLE_MANAGE_PERMISSION]
  );
  const pair: Invitee[] = [];
  for (const role of ['first', 'second']) {
    const admin = await createInvitee(ctx, `budget-leaver-${role}`);
    await assignServerRole(appContext().asyncDb, admin.id, 'admin');
    expect((await admin.request('GET', '/api/v1/settings')).status).toBe(200);
    pair.push(admin);
  }
  return pair as [Invitee, Invitee];
}

async function adminLeaving(ctx: TestApp): Promise<PreparedCall> {
  const [leaver] = await budgetAdmins(ctx);
  return { call: DELETION_CONFIRM, cookie: leaver.cookie };
}

async function pendingDeletion(ctx: TestApp): Promise<PreparedCall> {
  const leaver = await createInvitee(ctx, 'budget-pending-deletion');
  expect((await leaver.request('GET', '/api/v1/settings')).status).toBe(200);
  await ctx.sql.run(
    'UPDATE users SET deletion_requested_at = 1767225600, deletion_due_at = 1767830400 WHERE id = ?',
    [leaver.id]
  );
  return { call: {}, cookie: leaver.cookie };
}

const SWEEP_PHOTOS = [VEHICLE_ID, `${VEHICLE_ID}-2`];
const SWEEP_PHOTO_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

async function ownedCarWithTwoPhotos(): Promise<PreparedCall> {
  const check = async (res: Response) => {
    const listed = await dataOf<{ id: string }[]>(res);
    expect(listed.map((row) => row.id).sort()).toEqual([...SWEEP_PHOTOS].sort());
  };
  return { path: `/api/v1/photos/vehicle/${VEHICLE_ID}`, call: {}, check };
}

async function viewerThumbnailThroughOwnerDefault(
  ctx: TestApp,
  data: AuditData,
  path: string
): Promise<PreparedCall> {
  const db = appContext().asyncDb;
  const owned = eq(schema.userPreferences.userId, ctx.user.id);
  const [before] = await db
    .select({ storageConfig: schema.userPreferences.storageConfig })
    .from(schema.userPreferences)
    .where(owned);
  const storageConfig = {
    defaults: { vehicle_photos: `${VEHICLE_ID}-photos` },
    providerCategories: {},
  } as typeof schema.userPreferences.$inferInsert.storageConfig;
  await db
    .insert(schema.userPreferences)
    .values({ userId: ctx.user.id, storageConfig })
    .onConflictDoUpdate({ target: schema.userPreferences.userId, set: { storageConfig } });
  const check = async (res: Response) => {
    if (before) await db.update(schema.userPreferences).set(before).where(owned);
    else await db.delete(schema.userPreferences).where(owned);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(SWEEP_PHOTO_BYTES);
  };
  return { path, call: {}, cookie: data.members.viewer.cookie, check };
}

const WORST_PATH: Record<string, (ctx: TestApp, data: AuditData) => Promise<PreparedCall>> = {
  'GET /api/v1/photos/:entityType/:entityId': () => ownedCarWithTwoPhotos(),
  'GET /api/v1/photos/:entityType/:entityId/:photoId/thumbnail': (ctx, data) =>
    viewerThumbnailThroughOwnerDefault(
      ctx,
      data,
      `/api/v1/photos/vehicle/${VEHICLE_ID}/${VEHICLE_ID}-2/thumbnail`
    ),
  'GET /api/v1/vehicles/:vehicleId/photos/:photoId/thumbnail': (ctx, data) =>
    viewerThumbnailThroughOwnerDefault(
      ctx,
      data,
      `/api/v1/vehicles/${VEHICLE_ID}/photos/${VEHICLE_ID}/thumbnail`
    ),
  'POST /api/v1/auth/deletion': (ctx) => adminLeaving(ctx),
  'POST /api/v1/auth/deletion/cancel': (ctx) => pendingDeletion(ctx),
  'GET /api/v1/insurance/:id/terms/:termId/premium-check': (ctx, data) =>
    inflatedPremiumTerm(ctx, data.vehicleIds.slice(0, 2)),
  'PUT /api/v1/odometer/:id': (ctx, data) =>
    readingPastReminderDue(ctx, data.vehicleIds[4] as string),
  'PUT /api/v1/trips/:id': (ctx, data) =>
    tripEndOntoReadingPastReminderDue(ctx, data.vehicleIds[2] as string),
  'DELETE /api/v1/trips/:id': (ctx, data) =>
    tripDeleteWithReadingPhoto(ctx, data.vehicleIds[3] as string),
};

const BACKUP_PROVIDER = 'budget-backup-provider';
const PHOTOS_PROVIDER = 'budget-photos-provider';
const OWN_FINISHED_JOB = '00000000-0000-4000-8000-000000000002';
const LAST_BACKUP_AT = '2024-06-01T00:00:00.000Z';
const PENDING_SINCE = '2024-06-02T00:00:00.000Z';
const VLM_REPLY = '{"amount": 23.45, "category": "fuel", "vendor": "Shell"}';
const realFetch = globalThis.fetch;

async function dataOf<T>(res: Response, status = 200): Promise<T> {
  const body = await json<DataEnvelope<T>>(res);
  expect(res.status, JSON.stringify(body)).toBe(status);
  return body.data;
}

async function userWithOneStorageProvider(ctx: TestApp): Promise<Invitee> {
  const user = await createInvitee(ctx, 'budget-storage');
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES (?, ?, 'storage', 'fake', 'Budget backups', '', 'active')`,
    [BACKUP_PROVIDER, user.id]
  );
  const zipBackup = { enabled: true, folderPath: 'VROOM', retentionCount: 5 };
  const backupConfig = {
    providers: { [BACKUP_PROVIDER]: { ...zipBackup, lastBackupAt: LAST_BACKUP_AT } },
  };
  await ctx.sql.run(
    'INSERT INTO user_preferences (user_id, backup_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET backup_config = excluded.backup_config',
    [user.id, JSON.stringify(backupConfig)]
  );
  return user;
}

let storageUser: Promise<Invitee> | undefined;

async function oneStorageProvider(
  ctx: TestApp,
  check: (res: Response) => Promise<void>
): Promise<PreparedCall> {
  storageUser ??= userWithOneStorageProvider(ctx);
  return { call: {}, cookie: (await storageUser).cookie, check };
}

async function noPhotoRestore(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-photo-restore');
  const check = async (res: Response) => expect(await dataOf<unknown>(res)).toBeNull();
  return { call: {}, cookie: user.cookie, check };
}

async function ownFinishedRestoreJob(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-restore-job');
  finishedRestoreJobForTests(user.id, OWN_FINISHED_JOB, { success: true });
  const check = async (res: Response) =>
    expect((await dataOf<{ state: string }>(res)).state).toBe('done');
  return {
    path: `/api/v1/sync/restore/jobs/${OWN_FINISHED_JOB}`,
    call: {},
    cookie: user.cookie,
    check,
  };
}

const vlmReply = async () =>
  new Response(JSON.stringify({ choices: [{ message: { content: VLM_REPLY } }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

function stopReceiptStubs(): void {
  setPhotosServiceBuilderForTest(null);
  clearReceiptDraftCache();
  globalThis.fetch = realFetch;
}

async function ownVisionProvider(user: Invitee): Promise<void> {
  const vlm = await user.request('POST', '/api/v1/providers', {
    domain: 'vlm',
    providerType: 'openai-compatible',
    displayName: 'Budget VLM',
    credentials: { apiKey: ['budget', 'vlm', 'key'].join('-') },
    config: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
  });
  expect(vlm.status, await vlm.clone().text()).toBe(201);
}

async function oneReceiptDraft(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-receipts');
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
     VALUES (?, ?, 'storage', 'google-photos', 'Budget photos', '', ?, 'active')`,
    [PHOTOS_PROVIDER, user.id, JSON.stringify({ albumId: 'album-vroom' })]
  );
  await ownVisionProvider(user);
  const store = new FakePhotosStore();
  store.seedSearchablePhotos([{ filename: 'budget-receipt.jpg' }]);
  setPhotosServiceBuilderForTest(
    () => new GooglePhotosService('budget-token', makeFakePhotosClient(store), 'album-vroom')
  );
  globalThis.fetch = vlmReply as unknown as typeof fetch;
  const check = async (res: Response) => {
    try {
      expect((await dataOf<{ drafts: unknown[] }>(res)).drafts).toEqual([
        {
          photoId: store.searchableIds[0],
          draft: JSON.parse(VLM_REPLY),
          thumbnailUrl: expect.any(String),
        },
      ]);
    } finally {
      stopReceiptStubs();
    }
  };
  return { call: {}, cookie: user.cookie, check };
}

const COMMUNITY_BUCKET = 'efficiency|honda-civic|2019|gas';
const COMMUNITY_ROW = 'budget-community-civic';
const communityConfig = CONFIG.communityStats as { mode: 'off' | 'local' };
const communityModeWas = communityConfig.mode;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const publishedBucketSize = () => Math.max(40, publishedCount(CONFIG.communityStats.minGroup));

async function publishedCivicBucket(ctx: TestApp): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO community_stats (id, scope, metric, bucket_key, currency, unit, n_published, mean, computed_at, schema_version)
     VALUES (?, 'local', 'efficiency', ?, NULL, 'km_per_l', ?, 12, ?, ?)`,
    [COMMUNITY_ROW, COMMUNITY_BUCKET, publishedBucketSize(), nowSeconds(), COMMUNITY_SCHEMA_VERSION]
  );
  await ctx.sql.run(
    "INSERT INTO community_refreshes (scope, refreshed_at) VALUES ('local', ?) ON CONFLICT(scope) DO UPDATE SET refreshed_at = excluded.refreshed_at",
    [nowSeconds()]
  );
}

async function unpublishCivicBucket(ctx: TestApp): Promise<void> {
  await ctx.sql.run('DELETE FROM community_stats WHERE id = ?', [COMMUNITY_ROW]);
  await ctx.sql.run("DELETE FROM community_refreshes WHERE scope = 'local'");
}

async function civicWithFuelHistory(user: Invitee): Promise<string> {
  const car = await user.request('POST', '/api/v1/vehicles', {
    make: 'Honda',
    model: 'Civic',
    year: 2019,
    catalogModelId: 'honda-civic',
  });
  const { id } = await dataOf<{ id: string }>(car, 201);
  for (let i = 0; i < 6; i++) {
    const fill = await user.request('POST', '/api/v1/expenses', {
      vehicleId: id,
      category: 'fuel',
      expenseAmount: 40,
      date: new Date(Date.now() - (6 - i) * 20 * 86_400_000).toISOString(),
      mileage: 10_000 + i * 300,
      volume: 10,
      fuelType: '87 (Regular)',
    });
    expect(fill.status, await fill.clone().text()).toBe(201);
  }
  return id;
}

async function optedInOwnerWithPublishedBucket(ctx: TestApp): Promise<PreparedCall> {
  communityConfig.mode = 'local';
  const user = await createInvitee(ctx, 'budget-community');
  const vehicleId = await civicWithFuelHistory(user);
  const optIn = await user.request('PUT', '/api/v1/settings', { communityStatsOptIn: true });
  expect(optIn.status, await optIn.clone().text()).toBe(200);
  await ctx.sql.run(
    'UPDATE user_preferences SET community_stats_consented_at = community_stats_consented_at - 86400 WHERE user_id = ?',
    [user.id]
  );
  await publishedCivicBucket(ctx);
  const check = async (res: Response) => {
    try {
      const { metrics } = await dataOf<{ metrics: { metric: string; status: string }[] }>(res);
      expect(metrics.find((m) => m.metric === 'efficiency')?.status).toBe('ok');
    } finally {
      await unpublishCivicBucket(ctx);
      communityConfig.mode = communityModeWas;
    }
  };
  return {
    path: `/api/v1/community/compare?vehicleId=${vehicleId}`,
    call: {},
    cookie: user.cookie,
    check,
  };
}

function receiptForm(): FormData {
  const form = new FormData();
  form.set('image', new File([PHOTO_BYTES], 'budget-receipt.jpg', { type: 'image/jpeg' }));
  return form;
}

async function receiptParsedByOwnProvider(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-receipt-parse');
  await ownVisionProvider(user);
  globalThis.fetch = vlmReply as unknown as typeof fetch;
  const check = async (res: Response) => {
    try {
      expect((await dataOf<{ draft: unknown }>(res)).draft).toEqual(JSON.parse(VLM_REPLY));
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  return { call: { form: receiptForm }, cookie: user.cookie, check };
}

const ASSISTANT_REPLY = 'You have one car: a Budget Corolla.';

async function assistantListsOneCar(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-assistant');
  const car = await user.request('POST', '/api/v1/vehicles', {
    make: 'Toyota',
    model: 'Corolla',
    year: 2021,
    nickname: 'Budget Corolla',
  });
  expect(car.status, await car.clone().text()).toBe(201);
  const llm = await user.request('POST', '/api/v1/providers', {
    domain: 'llm',
    providerType: 'openai-compatible',
    displayName: 'Budget assistant',
    credentials: { apiKey: ['budget', 'llm', 'key'].join('-') },
    config: { model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' },
  });
  expect(llm.status, await llm.clone().text()).toBe(201);
  stubScript([callTurn('listVehicles', '{}', 'budget-call'), answerTurn(ASSISTANT_REPLY)]);
  const check = async (res: Response) => {
    try {
      expect(await dataOf<{ reply: string; toolsUsed: string[] }>(res)).toEqual({
        reply: ASSISTANT_REPLY,
        toolsUsed: ['listVehicles'],
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  return { call: { body: { message: 'What cars do I have?' } }, cookie: user.cookie, check };
}

const SHEETS_PROVIDER = 'budget-sheets-provider';
const sheetsUsers = new Set<string>();

async function stopSheetsInactivityTimers(): Promise<void> {
  await activityChecksSettled();
  for (const userId of sheetsUsers) activityTracker.stopTracking(userId);
  sheetsUsers.clear();
}

async function sheetsBackupConfig(userId: string): Promise<ProviderBackupSettings | undefined> {
  const row = await appContext()
    .asyncDb.select({ backupConfig: schema.userPreferences.backupConfig })
    .from(schema.userPreferences)
    .where(eq(schema.userPreferences.userId, userId));
  return row[0]?.backupConfig?.providers[SHEETS_PROVIDER];
}

async function autoPausedSheets(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-sheets');
  sheetsUsers.add(user.id);
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES (?, ?, 'storage', 'google-drive', 'Budget sheets', '', 'active')`,
    [SHEETS_PROVIDER, user.id]
  );
  const paused = {
    enabled: false,
    folderPath: 'VROOM',
    retentionCount: 5,
    sheetsSyncEnabled: true,
    sheetsSpreadsheetId: 'budget-sheet',
    sheetsAutoPausedAt: PENDING_SINCE,
  };
  await ctx.sql.run(
    'INSERT INTO user_preferences (user_id, backup_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET backup_config = excluded.backup_config',
    [user.id, JSON.stringify({ providers: { [SHEETS_PROVIDER]: paused } })]
  );
  const check = async (res: Response) => {
    try {
      expect(res.status).toBe(200);
      const resumed = await sheetsBackupConfig(user.id);
      expect(resumed?.sheetsAutoPausedAt ?? null).toBeNull();
      expect(resumed?.sheetsSyncEnabled).toBe(true);
    } finally {
      await stopSheetsInactivityTimers();
    }
    expect(activityTracker.getSyncStatus(user.id).lastActivity).toBeUndefined();
  };
  return {
    path: `/api/v1/sync/sheets/${SHEETS_PROVIDER}/resume`,
    call: { body: {} },
    cookie: user.cookie,
    check,
  };
}

async function budgetAdmin(ctx: TestApp, idPrefix: string): Promise<Invitee> {
  const admin = await createInvitee(ctx, idPrefix);
  await assignServerRole(appContext().asyncDb, admin.id, 'admin');
  return admin;
}

const BUDGET_ROLE_PERMISSION = 'server.users.read';

function serverRoleBody(name: string) {
  return { scope: 'server', name, permissions: [BUDGET_ROLE_PERMISSION] };
}

async function created<T>(res: Response): Promise<T> {
  const body = await json<DataEnvelope<T>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data;
}

async function serverRole(admin: Invitee, name: string): Promise<string> {
  const role = await created<{ id: string }>(
    await admin.request('POST', '/api/v1/roles', serverRoleBody(name))
  );
  return role.id;
}

async function adminWithOneCustomRole(ctx: TestApp): Promise<{ admin: Invitee; roleId: string }> {
  const admin = await budgetAdmin(ctx, 'budget-role-admin');
  return { admin, roleId: await serverRole(admin, 'Budget custom role') };
}

let customRole: Promise<{ admin: Invitee; roleId: string }> | undefined;

async function roleWriterAdmin(ctx: TestApp): Promise<Invitee> {
  customRole ??= adminWithOneCustomRole(ctx);
  const { admin } = await customRole;
  await expectStatus(await admin.request('GET', '/api/v1/settings'), 200);
  return admin;
}

async function expectStatus(res: Response, status: number): Promise<void> {
  expect(res.status, await res.clone().text()).toBe(status);
}

async function parkOtherRoleManagers(managerId: string): Promise<string[]> {
  const db = appContext().asyncDb;
  const others = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(
      and(
        ne(schema.users.id, managerId),
        isNull(schema.users.pendingApprovalAt),
        roleManageGrantOf(schema.users.id)
      )
    );
  const ids = others.map((row) => row.id);
  if (ids.length > 0) {
    await db
      .update(schema.users)
      .set({ pendingApprovalAt: new Date(PENDING_SINCE) })
      .where(inArray(schema.users.id, ids));
  }
  return ids;
}

async function unparkRoleManagers(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await appContext()
    .asyncDb.update(schema.users)
    .set({ pendingApprovalAt: null })
    .where(inArray(schema.users.id, ids));
}

function asSoleRoleManager(
  scenario: (ctx: TestApp, writer: Invitee) => Promise<PreparedCall>
): (ctx: TestApp) => Promise<PreparedCall> {
  return async (ctx) => {
    const writer = await roleWriterAdmin(ctx);
    const prepared = await scenario(ctx, writer);
    const parked = await parkOtherRoleManagers(writer.id);
    const check = async (res: Response) => {
      await unparkRoleManagers(parked);
      await prepared.check?.(res);
    };
    return { ...prepared, cookie: writer.cookie, check };
  };
}

async function oneCustomRole(ctx: TestApp): Promise<PreparedCall> {
  customRole ??= adminWithOneCustomRole(ctx);
  const { admin, roleId } = await customRole;
  const check = async (res: Response) => {
    const custom = (await dataOf<{ id: string; builtIn: boolean }[]>(res)).filter(
      (role) => !role.builtIn
    );
    expect(custom.map((role) => role.id)).toEqual([roleId]);
  };
  return { path: '/api/v1/roles?scope=server', call: {}, cookie: admin.cookie, check };
}

async function customRolePermissions(ctx: TestApp): Promise<PreparedCall> {
  customRole ??= adminWithOneCustomRole(ctx);
  const { admin, roleId } = await customRole;
  const check = async (res: Response) =>
    expect((await dataOf<{ permissions: string[] }>(res)).permissions).toEqual([
      'server.users.read',
    ]);
  return { path: `/api/v1/roles/${roleId}/permissions`, call: {}, cookie: admin.cookie, check };
}

interface CreatedRole {
  name: string;
  builtIn: boolean;
  permissions: string[];
}

async function createOneRole(): Promise<PreparedCall> {
  const check = async (res: Response) =>
    expect(await created<CreatedRole>(res)).toEqual(
      expect.objectContaining({
        name: 'Budget created role',
        builtIn: false,
        permissions: [BUDGET_ROLE_PERMISSION],
      })
    );
  return { path: '/api/v1/roles', call: { body: serverRoleBody('Budget created role') }, check };
}

async function renameOneRole(writer: Invitee): Promise<PreparedCall> {
  const roleId = await serverRole(writer, 'Budget old name');
  const check = async (res: Response) =>
    expect(await dataOf<{ id: string; name: string }>(res)).toEqual(
      expect.objectContaining({ id: roleId, name: 'Budget new name' })
    );
  return { path: `/api/v1/roles/${roleId}`, call: { body: { name: 'Budget new name' } }, check };
}

const TWO_ROLE_PERMISSIONS = [BUDGET_ROLE_PERMISSION, 'server.audit.read'];

async function setTwoRolePermissions(writer: Invitee): Promise<PreparedCall> {
  const roleId = await serverRole(writer, 'Budget edited role');
  const check = async (res: Response) => {
    expect((await dataOf<{ permissions: string[] }>(res)).permissions).toEqual(
      TWO_ROLE_PERMISSIONS
    );
    const saved = await writer.request('GET', `/api/v1/roles/${roleId}/permissions`);
    expect([...(await dataOf<{ permissions: string[] }>(saved)).permissions].sort()).toEqual(
      [...TWO_ROLE_PERMISSIONS].sort()
    );
  };
  return {
    path: `/api/v1/roles/${roleId}/permissions`,
    call: { body: { permissions: TWO_ROLE_PERMISSIONS } },
    check,
  };
}

async function deleteUnassignedRole(writer: Invitee): Promise<PreparedCall> {
  const roleId = await serverRole(writer, 'Budget unused role');
  const check = async (res: Response) => {
    await expectStatus(res, 200);
    await expectStatus(await writer.request('GET', `/api/v1/roles/${roleId}/permissions`), 404);
  };
  return { path: `/api/v1/roles/${roleId}`, call: {}, check };
}

interface Assignment {
  userId: string;
  roleId: string;
  scopeId: string | null;
}

async function roleWithHolderToBe(ctx: TestApp, writer: Invitee, idPrefix: string) {
  const roleId = await serverRole(writer, `Budget role of ${idPrefix}`);
  const holder = await createInvitee(ctx, idPrefix);
  return { roleId, holderId: holder.id };
}

async function assignRoleToOneUser(ctx: TestApp, writer: Invitee): Promise<PreparedCall> {
  const { roleId, holderId } = await roleWithHolderToBe(ctx, writer, 'budget-role-holder');
  const check = async (res: Response) =>
    expect(await created<Assignment>(res)).toEqual(
      expect.objectContaining({ userId: holderId, roleId, scopeId: null })
    );
  return { path: '/api/v1/role-assignments', call: { body: { userId: holderId, roleId } }, check };
}

async function removeOneAssignment(ctx: TestApp, writer: Invitee): Promise<PreparedCall> {
  const { roleId, holderId } = await roleWithHolderToBe(ctx, writer, 'budget-role-former-holder');
  await created<Assignment>(
    await writer.request('POST', '/api/v1/role-assignments', { userId: holderId, roleId })
  );
  const path = `/api/v1/role-assignments?userId=${holderId}&roleId=${roleId}`;
  const check = async (res: Response) => {
    await expectStatus(res, 200);
    await expectStatus(await writer.request('DELETE', path), 404);
  };
  return { path, call: {}, check };
}

interface Override {
  userId: string;
  scope: string;
  scopeId: string | null;
  permission: string;
  effect: string;
}

function serverOverride(userId: string) {
  return { userId, scope: 'server', permission: BUDGET_ROLE_PERMISSION };
}

async function setOneOverride(ctx: TestApp): Promise<PreparedCall> {
  const target = await createInvitee(ctx, 'budget-override-target');
  const check = async (res: Response) =>
    expect(await dataOf<Override>(res)).toEqual(
      expect.objectContaining({ ...serverOverride(target.id), scopeId: null, effect: 'allow' })
    );
  return {
    path: '/api/v1/overrides',
    call: { body: { ...serverOverride(target.id), effect: 'allow' } },
    check,
  };
}

async function removeOneOverride(ctx: TestApp, writer: Invitee): Promise<PreparedCall> {
  const target = await createInvitee(ctx, 'budget-override-former-target');
  await expectStatus(
    await writer.request('PUT', '/api/v1/overrides', {
      ...serverOverride(target.id),
      effect: 'allow',
    }),
    200
  );
  const query = new URLSearchParams(serverOverride(target.id)).toString();
  const check = async (res: Response) => {
    await expectStatus(res, 200);
    const left = await writer.request('GET', `/api/v1/overrides?userId=${target.id}&scope=server`);
    expect(await dataOf<Override[]>(left)).toEqual([]);
  };
  return { path: `/api/v1/overrides?${query}`, call: {}, check };
}

async function oneOwnOverride(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-override');
  await ctx.sql.run(
    "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('budget-own-override', ?, 'server', NULL, 'server.users.read', 'allow')",
    [user.id]
  );
  const check = async (res: Response) =>
    expect((await dataOf<{ id: string }[]>(res)).map((row) => row.id)).toEqual([
      'budget-own-override',
    ]);
  return {
    path: `/api/v1/overrides?userId=${user.id}&scope=server`,
    call: {},
    cookie: user.cookie,
    check,
  };
}

async function onePendingInvite(ctx: TestApp): Promise<PreparedCall> {
  const admin = await budgetAdmin(ctx, 'budget-invite-admin');
  const invite = await admin.request('POST', '/api/v1/admin/invites', {
    email: 'budget-invitee@test.invalid',
  });
  const created = await json<DataEnvelope<{ id: string }>>(invite);
  expect(invite.status, JSON.stringify(created)).toBe(201);
  const check = async (res: Response) =>
    expect(await dataOf<{ id: string; status: string }[]>(res)).toEqual([
      expect.objectContaining({ id: created.data.id, status: 'active' }),
    ]);
  return { path: '/api/v1/admin/invites', call: {}, cookie: admin.cookie, check };
}

async function onePendingAccount(ctx: TestApp): Promise<PreparedCall> {
  const admin = await budgetAdmin(ctx, 'budget-approver');
  await appContext()
    .asyncDb.insert(schema.users)
    .values({
      id: 'budget-pending-account',
      email: 'budget-pending@test.invalid',
      displayName: 'Budget pending',
      pendingApprovalAt: new Date(PENDING_SINCE),
    });
  const check = async (res: Response) =>
    expect((await dataOf<{ id: string }[]>(res)).map((account) => account.id)).toEqual([
      'budget-pending-account',
    ]);
  return { path: '/api/v1/admin/pending-accounts', call: {}, cookie: admin.cookie, check };
}

const RENAMED = 'Budget renamed';

const storedIdOf = (user: Invitee) =>
  storedSessionId(user.cookie.slice(`${SESSION_COOKIE_NAME}=`.length));

async function sessionsOf(userId: string): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, userId));
  return rows.map((row) => row.id);
}

async function expiresAtOf(storedId: string): Promise<number> {
  const [row] = await appContext()
    .asyncDb.select({ expiresAt: schema.sessions.expiresAt })
    .from(schema.sessions)
    .where(eq(schema.sessions.id, storedId));
  return Number(row?.expiresAt);
}

async function withTwoSessions(ctx: TestApp, idPrefix: string) {
  const user = await createInvitee(ctx, idPrefix);
  const other = await appContext().sessions.create(user.id, { signInMethod: 'github' });
  const otherStored = storedSessionId(other.id);
  expect((await sessionsOf(user.id)).sort()).toEqual([storedIdOf(user), otherStored].sort());
  return { user, otherStored };
}

async function linkSignIn(userId: string, providerType: string): Promise<string> {
  const [row] = await appContext()
    .asyncDb.insert(schema.userProviders)
    .values({
      userId,
      domain: 'auth',
      providerType,
      providerAccountId: `${userId}-${providerType}`,
      displayName: providerType,
      credentials: '',
    })
    .returning({ id: schema.userProviders.id });
  return row?.id as string;
}

async function signInMethodsOf(userId: string): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.select({ id: schema.userProviders.id })
    .from(schema.userProviders)
    .where(eq(schema.userProviders.userId, userId));
  return rows.map((row) => row.id);
}

async function oneSessionLogout(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-logout');
  expect(await sessionsOf(user.id)).toEqual([storedIdOf(user)]);
  const check = async (res: Response) => {
    expect(res.status, JSON.stringify(await json<unknown>(res))).toBe(200);
    expect(await sessionsOf(user.id)).toEqual([]);
  };
  return { path: '/api/v1/auth/logout', call: {}, cookie: user.cookie, check };
}

async function sessionDueForRefresh(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-refresh');
  const storedId = storedIdOf(user);
  const dueAt = Math.floor((Date.now() + CONFIG.auth.sessionDuration / 4) / 1000);
  const ready = async () => {
    await appContext()
      .asyncDb.update(schema.sessions)
      .set({ expiresAt: dueAt })
      .where(eq(schema.sessions.id, storedId));
  };
  const check = async (res: Response) => {
    expect(res.status, JSON.stringify(await json<unknown>(res))).toBe(200);
    expect(res.headers.get('set-cookie') ?? '').toContain(SESSION_COOKIE_NAME);
    expect(await expiresAtOf(storedId)).toBeGreaterThan(dueAt);
  };
  return { path: '/api/v1/auth/refresh', call: {}, cookie: user.cookie, ready, check };
}

async function displayNameChange(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-rename');
  const check = async (res: Response) => {
    expect(res.status, JSON.stringify(await json<unknown>(res))).toBe(200);
    const [row] = await appContext()
      .asyncDb.select({ displayName: schema.users.displayName })
      .from(schema.users)
      .where(eq(schema.users.id, user.id));
    expect(row?.displayName).toBe(RENAMED);
  };
  return {
    path: '/api/v1/auth/me',
    call: { body: { displayName: RENAMED } },
    cookie: user.cookie,
    check,
  };
}

function expectData(expected: object, status = 200): (res: Response) => Promise<void> {
  return async (res) =>
    expect(await dataOf<object>(res, status)).toEqual(expect.objectContaining(expected));
}

let writesAdmin: Promise<Invitee> | undefined;

function adminForWrites(ctx: TestApp): Promise<Invitee> {
  writesAdmin ??= budgetAdmin(ctx, 'budget-writes-admin');
  return writesAdmin;
}

async function adminCall(
  ctx: TestApp,
  path: string,
  call: SweepCall,
  check: (res: Response) => Promise<void>
): Promise<PreparedCall> {
  return { path, call, cookie: (await adminForWrites(ctx)).cookie, check };
}

async function newInvite(ctx: TestApp): Promise<PreparedCall> {
  const email = 'budget-new-invite@test.invalid';
  const check = expectData({ email, status: 'active' }, 201);
  return adminCall(ctx, '/api/v1/admin/invites', { body: { email } }, check);
}

async function revokedInvite(ctx: TestApp): Promise<PreparedCall> {
  const admin = await adminForWrites(ctx);
  const res = await admin.request('POST', '/api/v1/admin/invites', {
    email: 'budget-revoked-invite@test.invalid',
  });
  const created = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(created)).toBe(201);
  const check = expectData({ id: created.data.id, status: 'revoked' });
  return adminCall(ctx, `/api/v1/admin/invites/${created.data.id}`, {}, check);
}

async function pendingAccountId(id: string): Promise<string> {
  await appContext()
    .asyncDb.insert(schema.users)
    .values({
      id,
      email: `${id}@test.invalid`,
      displayName: 'Budget pending',
      pendingApprovalAt: new Date(PENDING_SINCE),
    });
  return id;
}

async function approvedAccount(ctx: TestApp): Promise<PreparedCall> {
  const id = await pendingAccountId('budget-approved-account');
  const path = `/api/v1/admin/pending-accounts/${id}/approve`;
  return adminCall(ctx, path, {}, expectData({ id }));
}

async function rejectedAccount(ctx: TestApp): Promise<PreparedCall> {
  const id = await pendingAccountId('budget-rejected-account');
  return adminCall(ctx, `/api/v1/admin/pending-accounts/${id}`, {}, expectData({ id }));
}

async function disabledUser(ctx: TestApp): Promise<PreparedCall> {
  const { id } = await createInvitee(ctx, 'budget-disabled-user');
  const check = expectData({ id, status: 'disabled' });
  return adminCall(ctx, `/api/v1/admin/users/${id}/disable`, {}, check);
}

async function enabledUser(ctx: TestApp): Promise<PreparedCall> {
  const { id } = await createInvitee(ctx, 'budget-enabled-user');
  await ctx.sql.run('UPDATE users SET disabled_at = 1767225600 WHERE id = ?', [id]);
  const check = expectData({ id, status: 'active' });
  return adminCall(ctx, `/api/v1/admin/users/${id}/enable`, {}, check);
}

async function signedOutUser(ctx: TestApp): Promise<PreparedCall> {
  const { id } = await createInvitee(ctx, 'budget-signed-out-user');
  const check = expectData({ id, ended: 1 });
  return adminCall(ctx, `/api/v1/admin/users/${id}/sessions/end`, {}, check);
}

async function leaverWithSharedCar(ctx: TestApp, idPrefix: string) {
  const leaver = await createInvitee(ctx, idPrefix);
  const sharee = await createInvitee(ctx, `${idPrefix}-sharee`);
  const carId = `${idPrefix}-car`;
  await seedCar(ctx, carId, leaver.id);
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, 'editor', 'accepted', ?)",
    [`${carId}-share`, carId, leaver.id, sharee.id, sharee.email]
  );
  return { leaver, sharee, carId };
}

const answersOk = async (res: Response) => expect(res.status, await res.text()).toBe(200);

async function adminDeletionPreview(ctx: TestApp): Promise<PreparedCall> {
  const { leaver, carId } = await leaverWithSharedCar(ctx, 'budget-preview-leaver');
  const check = expectData({
    sharedVehicleCount: 1,
    sharedCars: [expect.objectContaining({ id: carId })],
  });
  return adminCall(ctx, `/api/v1/admin/users/${leaver.id}/deletion`, {}, check);
}

async function adminScheduledDeletion(ctx: TestApp): Promise<PreparedCall> {
  const leaver = await createInvitee(ctx, 'budget-admin-deleted');
  const path = `/api/v1/admin/users/${leaver.id}/deletion`;
  return adminCall(ctx, path, { body: { confirm: leaver.email } }, expectData({ id: leaver.id }));
}

async function adminHandedOverCar(ctx: TestApp): Promise<PreparedCall> {
  const { leaver, sharee, carId } = await leaverWithSharedCar(ctx, 'budget-hand-over-leaver');
  const path = `/api/v1/admin/users/${leaver.id}/deletion/cars/${carId}/hand-over`;
  return adminCall(ctx, path, { body: { toUserId: sharee.id } }, answersOk);
}

async function adminDeletedCar(ctx: TestApp): Promise<PreparedCall> {
  const { leaver, carId } = await leaverWithSharedCar(ctx, 'budget-car-delete-leaver');
  const path = `/api/v1/admin/users/${leaver.id}/deletion/cars/${carId}`;
  return adminCall(ctx, path, {}, answersOk);
}

const signupConfig = CONFIG.signup as { mode?: string };
const signupModeWas = signupConfig.mode;

async function toggledSignupMode(ctx: TestApp): Promise<PreparedCall> {
  signupConfig.mode = undefined;
  const admin = await adminForWrites(ctx);
  const current = await dataOf<{ mode: string; modeLocked: boolean }>(
    await admin.request('GET', '/api/v1/admin/signup')
  );
  expect(current.modeLocked).toBe(false);
  const mode = current.mode === 'approval' ? 'invite' : 'approval';
  return adminCall(ctx, '/api/v1/admin/signup', { body: { mode } }, expectData({ mode }));
}

const FAKE_STORAGE = {
  domain: 'storage',
  providerType: 'fake',
  displayName: 'Budget storage',
  credentials: {},
};

async function userWithFakeStorage(
  ctx: TestApp,
  idPrefix: string
): Promise<{ user: Invitee; providerId: string }> {
  const user = await createInvitee(ctx, idPrefix);
  const res = await user.request('POST', '/api/v1/providers', FAKE_STORAGE);
  const created = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(created)).toBe(201);
  return { user, providerId: created.data.id };
}

async function addOneProvider(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-provider-add');
  const check = async (res: Response) => {
    const created = await json<DataEnvelope<{ providerType: string }>>(res);
    expect(res.status, JSON.stringify(created)).toBe(201);
    expect(created.data.providerType).toBe('fake');
  };
  return { call: { body: FAKE_STORAGE }, cookie: user.cookie, check };
}

async function renameProvider(ctx: TestApp): Promise<PreparedCall> {
  const { user, providerId } = await userWithFakeStorage(ctx, 'budget-provider-rename');
  const check = async (res: Response) =>
    expect((await dataOf<{ displayName: string }>(res)).displayName).toBe('Budget renamed');
  return {
    path: `/api/v1/providers/${providerId}`,
    call: { body: { displayName: 'Budget renamed' } },
    cookie: user.cookie,
    check,
  };
}

async function endOtherSession(ctx: TestApp): Promise<PreparedCall> {
  const { user, otherStored } = await withTwoSessions(ctx, 'budget-end-session');
  const check = async (res: Response) => {
    expect(res.status).toBe(204);
    expect(await sessionsOf(user.id)).toEqual([storedIdOf(user)]);
  };
  return {
    path: `/api/v1/auth/sessions/${sessionHandleOf(otherStored)}`,
    call: {},
    cookie: user.cookie,
    check,
  };
}

async function deleteProviderWithoutPhotos(ctx: TestApp): Promise<PreparedCall> {
  const { user, providerId } = await userWithFakeStorage(ctx, 'budget-provider-delete');
  const check = async (res: Response) => {
    expect(res.status, await res.clone().text()).toBe(204);
    const left = await ctx.sql.all('SELECT id FROM user_providers WHERE id = ?', [providerId]);
    expect(left).toEqual([]);
  };
  return { path: `/api/v1/providers/${providerId}`, call: {}, cookie: user.cookie, check };
}

async function backfillWithoutPhotos(ctx: TestApp): Promise<PreparedCall> {
  const { user, providerId } = await userWithFakeStorage(ctx, 'budget-provider-backfill');
  const check = async (res: Response) =>
    expect(await dataOf<{ created: number }>(res)).toEqual({ created: 0 });
  return {
    path: `/api/v1/providers/${providerId}/backfill`,
    call: {},
    cookie: user.cookie,
    check,
  };
}

async function endOtherSessions(ctx: TestApp): Promise<PreparedCall> {
  const { user } = await withTwoSessions(ctx, 'budget-end-sessions');
  const check = async (res: Response) => {
    const parsed = await json<DataEnvelope<{ ended: number }>>(res);
    expect(res.status, JSON.stringify(parsed)).toBe(200);
    expect(parsed.data.ended).toBe(1);
    expect(await sessionsOf(user.id)).toEqual([storedIdOf(user)]);
  };
  return { path: '/api/v1/auth/sessions', call: {}, cookie: user.cookie, check };
}

async function unlinkOneOfTwo(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-unlink');
  const kept = await linkSignIn(user.id, 'google');
  const unlinked = await linkSignIn(user.id, 'github');
  const check = async (res: Response) => {
    expect(res.status).toBe(204);
    expect(await signInMethodsOf(user.id)).toEqual([kept]);
  };
  return { path: `/api/v1/auth/accounts/${unlinked}`, call: {}, cookie: user.cookie, check };
}

const PHOTO_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

function onePhotoForm(): FormData {
  const form = new FormData();
  form.set('photo', new File([PHOTO_BYTES], 'car.jpg', { type: 'image/jpeg' }));
  return form;
}

async function carWithPhotoStorage(
  ctx: TestApp,
  idPrefix: string
): Promise<{ user: Invitee; vehicleId: string }> {
  const { user, providerId } = await userWithFakeStorage(ctx, idPrefix);
  const storageConfig = { defaults: { vehicle_photos: providerId }, providerCategories: {} };
  await ctx.sql.run(
    'INSERT INTO user_preferences (user_id, storage_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET storage_config = excluded.storage_config',
    [user.id, JSON.stringify(storageConfig)]
  );
  const res = await user.request('POST', '/api/v1/vehicles', {
    make: 'Toyota',
    model: 'Camry',
    year: 2022,
    initialMileage: 1000,
  });
  const created = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(created)).toBe(201);
  return { user, vehicleId: created.data.id };
}

async function firstCarPhoto(
  ctx: TestApp,
  idPrefix: string,
  pathOf: (vehicleId: string) => string
): Promise<PreparedCall> {
  const { user, vehicleId } = await carWithPhotoStorage(ctx, idPrefix);
  const check = async (res: Response) => {
    const created = await json<DataEnvelope<{ entityId: string; isCover: boolean }>>(res);
    expect(res.status, JSON.stringify(created)).toBe(201);
    expect(created.data).toMatchObject({ entityId: vehicleId, isCover: true });
  };
  return { path: pathOf(vehicleId), call: { form: onePhotoForm }, cookie: user.cookie, check };
}

const BACKUP_FIXTURE = join(
  import.meta.dir,
  '../api/sync/__tests__/fixtures/backup-4.1.0-former-member'
);
const FIXTURE_IDS = /"(veh|exp|grp)-/g;
const FIXTURE_VEHICLES = ['veh-1', 'veh-2'];
const FIXTURE_EXPENSES = 4;
const RESTORED_UPLOAD = '00000000-0000-4000-8000-000000000003';
const CANCELLED_UPLOAD = '00000000-0000-4000-8000-000000000004';

function fixtureBackup(idPrefix: string): Buffer {
  const zip = new ZipArchive();
  for (const name of readdirSync(BACKUP_FIXTURE).sort()) {
    const text = readFileSync(join(BACKUP_FIXTURE, name), 'utf8');
    zip.addFile(name, Buffer.from(text.replace(FIXTURE_IDS, `"${idPrefix}-$1-`)));
  }
  return zip.toBuffer();
}

const backupFile = fixtureBackup('budget-upload');

const idempotent = (key: string) => ({ 'Idempotency-Key': `budget-${key}` });

function expectMergeSaved(
  ctx: TestApp,
  userId: string,
  idPrefix: string
): (res: Response) => Promise<void> {
  return async (res) => {
    const result = await dataOf<{ success: boolean; imported: object }>(res);
    expect(result.success).toBe(true);
    expect(result.imported).toMatchObject({ vehicles: 2, expenses: FIXTURE_EXPENSES });
    const ids = FIXTURE_VEHICLES.map((id) => `${idPrefix}-${id}`);
    const cars = await ctx.sql.all<{ id: string }>(
      'SELECT id FROM vehicles WHERE user_id = ? AND id IN (?, ?) ORDER BY id',
      [userId, ...ids]
    );
    expect(cars.map((car) => car.id)).toEqual(ids);
    const saved = await ctx.sql.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM expenses WHERE vehicle_id IN (?, ?)',
      ids
    );
    expect(Number(saved?.n)).toBe(FIXTURE_EXPENSES);
  };
}

async function mergeUploadedBackup(ctx: TestApp): Promise<PreparedCall> {
  const idPrefix = 'budget-restore-file';
  const user = await createInvitee(ctx, idPrefix);
  const file = fixtureBackup(idPrefix);
  const form = () => {
    const body = new FormData();
    body.set('file', new File([file], 'backup.zip', { type: 'application/zip' }));
    body.set('mode', 'merge');
    return body;
  };
  return {
    call: { headers: idempotent('from-backup'), form },
    cookie: user.cookie,
    check: expectMergeSaved(ctx, user.id, idPrefix),
  };
}

async function mergeProviderBackup(ctx: TestApp): Promise<PreparedCall> {
  const idPrefix = 'budget-restore-provider';
  const { user, providerId } = await userWithFakeStorage(ctx, idPrefix);
  const store = await getStorageProviderRegistry().getProvider(providerId, user.id);
  const stored = await store.upload({
    fileName: 'backup.zip',
    buffer: fixtureBackup(idPrefix),
    mimeType: 'application/zip',
    entityType: 'backup',
    entityId: user.id,
    pathHint: '',
    rawPath: 'VROOM',
  });
  const body = { sourceType: 'zip', providerId, fileRef: stored.externalId, mode: 'merge' };
  return {
    call: { headers: idempotent('from-provider'), body },
    cookie: user.cookie,
    check: expectMergeSaved(ctx, user.id, idPrefix),
  };
}

async function startOneUpload(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-upload-start');
  const check = async (res: Response) => {
    const started = await json<DataEnvelope<{ totalBytes: number; nextPart: number }>>(res);
    expect(res.status, JSON.stringify(started)).toBe(201);
    expect(started.data).toMatchObject({ totalBytes: backupFile.length, nextPart: 0 });
  };
  return { call: { body: { size: backupFile.length } }, cookie: user.cookie, check };
}

async function sendWholeBackupAsOnePart(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-upload-part');
  const res = await user.request('POST', '/api/v1/sync/restore/uploads', {
    size: backupFile.length,
  });
  const started = await json<DataEnvelope<{ uploadId: string }>>(res);
  expect(res.status, JSON.stringify(started)).toBe(201);
  const check = async (part: Response) =>
    expect(await dataOf<{ receivedBytes: number }>(part)).toMatchObject({
      receivedBytes: backupFile.length,
    });
  return {
    path: `/api/v1/sync/restore/uploads/${started.data.uploadId}/parts/0`,
    call: {},
    raw: backupFile,
    cookie: user.cookie,
    check,
  };
}

async function mergeCompletedUpload(ctx: TestApp): Promise<PreparedCall> {
  const idPrefix = 'budget-upload-restore';
  const user = await createInvitee(ctx, idPrefix);
  await openCompletedRestoreUploadForTests(user.id, RESTORED_UPLOAD, fixtureBackup(idPrefix));
  return {
    path: `/api/v1/sync/restore/uploads/${RESTORED_UPLOAD}/restore`,
    call: { headers: idempotent('from-upload'), body: { mode: 'merge' } },
    cookie: user.cookie,
    check: expectMergeSaved(ctx, user.id, idPrefix),
  };
}

async function cancelCompletedUpload(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-upload-cancel');
  await openCompletedRestoreUploadForTests(user.id, CANCELLED_UPLOAD, backupFile);
  const check = async (res: Response) => {
    expect(res.status, await res.clone().text()).toBe(200);
    const again = await user.request('DELETE', `/api/v1/sync/restore/uploads/${CANCELLED_UPLOAD}`);
    expect(again.status).toBe(404);
  };
  return {
    path: `/api/v1/sync/restore/uploads/${CANCELLED_UPLOAD}`,
    call: {},
    cookie: user.cookie,
    check,
  };
}

interface OneShare {
  shareId: string;
  invitee: Invitee;
}

async function oneShare(ctx: TestApp, label: string, accepted: boolean): Promise<OneShare> {
  const carId = `budget-share-${label}`;
  await seedCar(ctx, carId);
  const invitee = await createInvitee(ctx, carId);
  if (accepted) await invitee.acceptShare(carId, 'viewer');
  else
    await createdId(ctx, '/api/v1/shares', {
      vehicleId: carId,
      email: invitee.email,
      level: 'viewer',
    });
  const row = (await ctx.sql.get('SELECT id FROM vehicle_shares WHERE vehicle_id = ?', [
    carId,
  ])) as { id: string };
  return { shareId: row.id, invitee };
}

function shareEndsAs(
  ctx: TestApp,
  shareId: string,
  expected: { status: string; level?: string }
): (res: Response) => Promise<void> {
  return async (res) => {
    expect(res.status, await res.clone().text()).toBe(200);
    const row = await ctx.sql.get('SELECT status, level FROM vehicle_shares WHERE id = ?', [
      shareId,
    ]);
    expect(row).toMatchObject(expected);
  };
}

async function ownerResendsPendingShare(ctx: TestApp): Promise<PreparedCall> {
  const { shareId } = await oneShare(ctx, 'resend', false);
  const check = shareEndsAs(ctx, shareId, { status: 'pending' });
  return { path: `/api/v1/shares/${shareId}/resend`, call: {}, check };
}

async function inviteeAnswersPendingShare(
  ctx: TestApp,
  answer: 'accept' | 'decline'
): Promise<PreparedCall> {
  const { shareId, invitee } = await oneShare(ctx, answer, false);
  const status = answer === 'accept' ? 'accepted' : 'declined';
  const check = shareEndsAs(ctx, shareId, { status });
  return { path: `/api/v1/shares/${shareId}/${answer}`, call: {}, cookie: invitee.cookie, check };
}

async function ownerChangesAcceptedLevel(ctx: TestApp): Promise<PreparedCall> {
  const { shareId } = await oneShare(ctx, 'level', true);
  const check = shareEndsAs(ctx, shareId, { status: 'accepted', level: 'editor' });
  return { path: `/api/v1/shares/${shareId}`, call: { body: { level: 'editor' } }, check };
}

async function ownerShowsAcceptedFinancials(ctx: TestApp): Promise<PreparedCall> {
  const { shareId } = await oneShare(ctx, 'financials', true);
  const shown = shareEndsAs(ctx, shareId, { status: 'accepted' });
  const check = async (res: Response) => {
    await shown(res);
    expect((await dataOf<{ showsFinancials: boolean }>(res)).showsFinancials).toBe(true);
  };
  return { path: `/api/v1/shares/${shareId}/financials`, call: { body: { show: true } }, check };
}

async function ownerRevokesAcceptedShare(ctx: TestApp): Promise<PreparedCall> {
  const { shareId } = await oneShare(ctx, 'revoke', true);
  const check = shareEndsAs(ctx, shareId, { status: 'revoked' });
  return { path: `/api/v1/shares/${shareId}`, call: {}, check };
}

const GOOGLE_CREDENTIALS = ['googleClientId', 'googleClientSecret'] as const;
const authConfig = CONFIG.auth as Record<string, unknown>;
const googleCredentialsWere = Object.fromEntries(
  GOOGLE_CREDENTIALS.map((key) => [key, authConfig[key]])
);
const oauthStubs: { mockRestore: () => void }[] = [];
const LINK_CALLBACK = '/api/v1/auth/callback/link/google';
const PROVIDER_CALLBACK = '/api/v1/auth/callback/provider/google';
const PROVIDER_RETURN_TO = '/settings/providers';
const PROVIDER_NONCE = 'budget-provider-nonce';
const DRIVE_EMAIL = 'budget-drive@test.invalid';

function stopOAuthStubs(): void {
  for (const stub of oauthStubs.splice(0)) stub.mockRestore();
  Object.assign(authConfig, googleCredentialsWere);
  globalThis.fetch = realFetch;
}

async function googleReturn(user: Invitee, startPath: string, callback: string): Promise<string> {
  const start = await user.request('GET', startPath);
  expect(start.status, await start.clone().text()).toBe(302);
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  expect(state, 'the authorize redirect must carry a state').toBeTruthy();
  return `${callback}?code=budget-code&state=${encodeURIComponent(state ?? '')}`;
}

async function googleReturns(user: Invitee, startPath: string, callback: string) {
  const returns = [
    await googleReturn(user, startPath, callback),
    await googleReturn(user, startPath, callback),
  ];
  return () => returns.shift() ?? callback;
}

async function linkedGoogleAccountsOf(userId: string): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.select({ accountId: schema.userProviders.providerAccountId })
    .from(schema.userProviders)
    .where(
      and(
        eq(schema.userProviders.userId, userId),
        eq(schema.userProviders.domain, 'auth'),
        eq(schema.userProviders.providerType, 'google')
      )
    );
  return rows.map((row) => row.accountId ?? '').sort();
}

async function linkSecondGoogleSignIn(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-link-callback');
  for (const key of GOOGLE_CREDENTIALS) authConfig[key] = `budget-${key}`;
  let linked = 0;
  oauthStubs.push(
    spyOn(googleAuthProvider, 'validateAuthorizationCode').mockResolvedValue({
      accessToken: 'budget-access',
    }),
    spyOn(googleAuthProvider, 'fetchUserInfo').mockImplementation(async () => {
      linked += 1;
      return {
        providerAccountId: `budget-google-${linked}`,
        email: `budget-google-${linked}@test.invalid`,
        displayName: 'Budget Google',
      };
    })
  );
  const path = await googleReturns(user, '/api/v1/auth/link/google', LINK_CALLBACK);
  const check = async (res: Response) => {
    try {
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`${CONFIG.frontend.url}/profile?success=linked`);
      expect(await linkedGoogleAccountsOf(user.id)).toEqual(['budget-google-1', 'budget-google-2']);
    } finally {
      stopOAuthStubs();
    }
  };
  return { path, call: {}, cookie: user.cookie, check };
}

function googleDriveGrants(): void {
  oauthStubs.push(
    spyOn(googleStorageClient, 'validateAuthorizationCode').mockResolvedValue({
      accessToken: () => 'budget-access',
      hasRefreshToken: () => true,
      refreshToken: () => 'budget-refresh',
      hasScopes: () => true,
      scopes: () => [],
    } as unknown as Awaited<ReturnType<typeof googleStorageClient.validateAuthorizationCode>>)
  );
  globalThis.fetch = (async () =>
    Response.json({ email: DRIVE_EMAIL, email_verified: true })) as unknown as typeof fetch;
}

async function staleGoogleDrive(userId: string): Promise<string> {
  const [row] = await appContext()
    .asyncDb.insert(schema.userProviders)
    .values({
      userId,
      domain: 'storage',
      providerType: 'google-drive',
      displayName: 'Budget Drive',
      credentials: 'budget-stale',
      config: {},
      status: 'needs_reauth',
    })
    .returning({ id: schema.userProviders.id });
  return row?.id as string;
}

async function googleDriveRowsOf(providerIds: string[]) {
  const rows = await appContext()
    .asyncDb.select({
      id: schema.userProviders.id,
      status: schema.userProviders.status,
      config: schema.userProviders.config,
      credentials: schema.userProviders.credentials,
    })
    .from(schema.userProviders)
    .where(inArray(schema.userProviders.id, providerIds));
  return providerIds.map((id) => {
    const row = rows.find((candidate) => candidate.id === id);
    return { status: row?.status, config: row?.config, stale: row?.credentials === 'budget-stale' };
  });
}

function driveConnectPath(providerId: string): string {
  return `/api/v1/auth/providers/connect/google?returnTo=${encodeURIComponent(PROVIDER_RETURN_TO)}&nonce=${PROVIDER_NONCE}&providerId=${providerId}`;
}

async function reconnectGoogleDrive(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-provider-callback');
  const warmId = await staleGoogleDrive(user.id);
  const measuredId = await staleGoogleDrive(user.id);
  const returns = [
    await googleReturn(user, driveConnectPath(warmId), PROVIDER_CALLBACK),
    await googleReturn(user, driveConnectPath(measuredId), PROVIDER_CALLBACK),
  ];
  const needsReauth = { status: 'needs_reauth', config: {}, stale: true };
  const reconnected = { status: 'active', config: { accountEmail: DRIVE_EMAIL }, stale: false };
  expect(await googleDriveRowsOf([warmId, measuredId])).toEqual([needsReauth, needsReauth]);
  googleDriveGrants();
  const path = () => returns.shift() ?? PROVIDER_CALLBACK;
  const check = async (res: Response) => {
    try {
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(
        `${CONFIG.frontend.url}${PROVIDER_RETURN_TO}?provider_connected=true&nonce=${PROVIDER_NONCE}`
      );
      expect(returns).toEqual([]);
      expect(await googleDriveRowsOf([warmId, measuredId])).toEqual([reconnected, reconnected]);
    } finally {
      stopOAuthStubs();
    }
  };
  return { path, call: {}, cookie: user.cookie, check };
}

const MODEL_OK = { choices: [{ message: { role: 'assistant', content: 'OK' } }] };

async function testModelProvider(ctx: TestApp): Promise<PreparedCall> {
  const user = await createInvitee(ctx, 'budget-provider-test');
  const created = await user.request('POST', '/api/v1/providers', {
    domain: 'llm',
    providerType: 'openai-compatible',
    displayName: 'Budget model',
    credentials: { apiKey: ['budget', 'test', 'key'].join('-') },
    config: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const providerId = (await json<DataEnvelope<{ id: string }>>(created)).data.id;
  const modelCalls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    modelCalls.push(String(url));
    return Response.json(MODEL_OK);
  }) as unknown as typeof fetch;
  const check = async (res: Response) => {
    try {
      expect(await dataOf<object>(res)).toEqual({ ok: true, message: 'Connected' });
      expect(modelCalls).toHaveLength(1);
      const [saved] = await appContext()
        .asyncDb.select({
          status: schema.userProviders.status,
          lastCheckedAt: schema.userProviders.lastCheckedAt,
        })
        .from(schema.userProviders)
        .where(eq(schema.userProviders.id, providerId));
      expect(saved?.status).toBe('active');
      expect(saved?.lastCheckedAt).toBeInstanceOf(Date);
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  return { path: `/api/v1/providers/${providerId}/test`, call: {}, cookie: user.cookie, check };
}

async function setupCompletedAt(): Promise<Date | null> {
  const [row] = await appContext()
    .asyncDb.select({ at: schema.serverSettings.setupCompletedAt })
    .from(schema.serverSettings);
  return row?.at ?? null;
}

async function dropServerAdmin(userId: string): Promise<void> {
  await appContext()
    .asyncDb.delete(schema.roleAssignments)
    .where(
      and(
        eq(schema.roleAssignments.userId, userId),
        eq(schema.roleAssignments.roleId, builtInRoleId('admin'))
      )
    );
}

async function firstRunSetup(ctx: TestApp): Promise<PreparedCall> {
  signupConfig.mode = undefined;
  const admin = await budgetAdmin(ctx, 'budget-setup-admin');
  await appContext().asyncDb.update(schema.serverSettings).set({ setupCompletedAt: null });
  expect(await setupCompletedAt()).toBeNull();
  const check = async (res: Response) => {
    try {
      expect(await dataOf<{ mode: string }>(res)).toEqual(
        expect.objectContaining({ mode: 'open' })
      );
      expect(await setupCompletedAt()).toBeInstanceOf(Date);
    } finally {
      await dropServerAdmin(admin.id);
    }
  };
  return {
    path: '/api/v1/admin/setup',
    call: { body: { mode: 'open' } },
    cookie: admin.cookie,
    check,
  };
}

const BUDGET_SCENARIOS: Record<string, (ctx: TestApp) => Promise<PreparedCall>> = {
  'GET /api/v1/auth/callback/link/:authProvider': (ctx) => linkSecondGoogleSignIn(ctx),
  'GET /api/v1/auth/callback/provider/google': (ctx) => reconnectGoogleDrive(ctx),
  'POST /api/v1/providers/:id/test': (ctx) => testModelProvider(ctx),
  'POST /api/v1/admin/setup': (ctx) => firstRunSetup(ctx),
  'GET /api/v1/sync/backups/providers': (ctx) =>
    oneStorageProvider(ctx, async (res) => {
      const lists = await dataOf<{ providerId: string; backups: unknown[]; error?: string }[]>(res);
      expect(lists).toEqual([
        expect.objectContaining({ providerId: BACKUP_PROVIDER, backups: [] }),
      ]);
      expect(lists[0]?.error).toBeUndefined();
    }),
  'GET /api/v1/sync/restore/providers': (ctx) =>
    oneStorageProvider(ctx, async (res) => {
      const offered = await dataOf<{ providerId: string; sourceTypes: string[] }[]>(res);
      expect(offered).toEqual([
        expect.objectContaining({ providerId: BACKUP_PROVIDER, sourceTypes: ['zip'] }),
      ]);
    }),
  'GET /api/v1/sync/restore/photos': (ctx) => noPhotoRestore(ctx),
  'GET /api/v1/sync/restore/jobs/:jobId': (ctx) => ownFinishedRestoreJob(ctx),
  'GET /api/v1/photos/receipt-drafts': (ctx) => oneReceiptDraft(ctx),
  'GET /api/v1/community/compare': (ctx) => optedInOwnerWithPublishedBucket(ctx),
  'POST /api/v1/receipts/parse': (ctx) => receiptParsedByOwnProvider(ctx),
  'POST /api/v1/assistant/chat': (ctx) => assistantListsOneCar(ctx),
  'POST /api/v1/sync/sheets/:providerId/resume': (ctx) => autoPausedSheets(ctx),
  'GET /api/v1/roles': (ctx) => oneCustomRole(ctx),
  'GET /api/v1/roles/:id/permissions': (ctx) => customRolePermissions(ctx),
  'GET /api/v1/overrides': (ctx) => oneOwnOverride(ctx),
  'POST /api/v1/roles': asSoleRoleManager(createOneRole),
  'PATCH /api/v1/roles/:id': asSoleRoleManager((_ctx, writer) => renameOneRole(writer)),
  'PUT /api/v1/roles/:id/permissions': asSoleRoleManager((_ctx, writer) =>
    setTwoRolePermissions(writer)
  ),
  'DELETE /api/v1/roles/:id': asSoleRoleManager((_ctx, writer) => deleteUnassignedRole(writer)),
  'POST /api/v1/role-assignments': asSoleRoleManager(assignRoleToOneUser),
  'DELETE /api/v1/role-assignments': asSoleRoleManager(removeOneAssignment),
  'PUT /api/v1/overrides': asSoleRoleManager(setOneOverride),
  'DELETE /api/v1/overrides': asSoleRoleManager(removeOneOverride),
  'GET /api/v1/admin/invites': (ctx) => onePendingInvite(ctx),
  'GET /api/v1/admin/pending-accounts': (ctx) => onePendingAccount(ctx),
  'POST /api/v1/auth/logout': (ctx) => oneSessionLogout(ctx),
  'POST /api/v1/auth/refresh': (ctx) => sessionDueForRefresh(ctx),
  'PATCH /api/v1/auth/me': (ctx) => displayNameChange(ctx),
  'DELETE /api/v1/auth/sessions/:id': (ctx) => endOtherSession(ctx),
  'DELETE /api/v1/auth/sessions': (ctx) => endOtherSessions(ctx),
  'DELETE /api/v1/auth/accounts/:id': (ctx) => unlinkOneOfTwo(ctx),
  'POST /api/v1/admin/invites': (ctx) => newInvite(ctx),
  'DELETE /api/v1/admin/invites/:id': (ctx) => revokedInvite(ctx),
  'POST /api/v1/admin/pending-accounts/:id/approve': (ctx) => approvedAccount(ctx),
  'DELETE /api/v1/admin/pending-accounts/:id': (ctx) => rejectedAccount(ctx),
  'POST /api/v1/admin/users/:id/disable': (ctx) => disabledUser(ctx),
  'POST /api/v1/admin/users/:id/enable': (ctx) => enabledUser(ctx),
  'POST /api/v1/admin/users/:id/sessions/end': (ctx) => signedOutUser(ctx),
  'GET /api/v1/admin/users/:id/deletion': (ctx) => adminDeletionPreview(ctx),
  'POST /api/v1/admin/users/:id/deletion': (ctx) => adminScheduledDeletion(ctx),
  'POST /api/v1/admin/users/:id/deletion/cars/:vehicleId/hand-over': (ctx) =>
    adminHandedOverCar(ctx),
  'DELETE /api/v1/admin/users/:id/deletion/cars/:vehicleId': (ctx) => adminDeletedCar(ctx),
  'PUT /api/v1/admin/signup': (ctx) => toggledSignupMode(ctx),
  'POST /api/v1/shares/:id/resend': (ctx) => ownerResendsPendingShare(ctx),
  'POST /api/v1/shares/:id/accept': (ctx) => inviteeAnswersPendingShare(ctx, 'accept'),
  'POST /api/v1/shares/:id/decline': (ctx) => inviteeAnswersPendingShare(ctx, 'decline'),
  'PUT /api/v1/shares/:id': (ctx) => ownerChangesAcceptedLevel(ctx),
  'PUT /api/v1/shares/:id/financials': (ctx) => ownerShowsAcceptedFinancials(ctx),
  'DELETE /api/v1/shares/:id': (ctx) => ownerRevokesAcceptedShare(ctx),
  'POST /api/v1/providers': (ctx) => addOneProvider(ctx),
  'PUT /api/v1/providers/:id': (ctx) => renameProvider(ctx),
  'DELETE /api/v1/providers/:id': (ctx) => deleteProviderWithoutPhotos(ctx),
  'POST /api/v1/providers/:id/backfill': (ctx) => backfillWithoutPhotos(ctx),
  'POST /api/v1/vehicles/:vehicleId/photos': (ctx) =>
    firstCarPhoto(ctx, 'budget-car-photo', (id) => `/api/v1/vehicles/${id}/photos`),
  'POST /api/v1/photos/:entityType/:entityId': (ctx) =>
    firstCarPhoto(ctx, 'budget-entity-photo', (id) => `/api/v1/photos/vehicle/${id}`),
  'POST /api/v1/sync/restore/from-backup': (ctx) => mergeUploadedBackup(ctx),
  'POST /api/v1/sync/restore/from-provider': (ctx) => mergeProviderBackup(ctx),
  'POST /api/v1/sync/restore/uploads': (ctx) => startOneUpload(ctx),
  'PUT /api/v1/sync/restore/uploads/:uploadId/parts/:part': (ctx) => sendWholeBackupAsOnePart(ctx),
  'POST /api/v1/sync/restore/uploads/:uploadId/restore': (ctx) => mergeCompletedUpload(ctx),
  'DELETE /api/v1/sync/restore/uploads/:uploadId': (ctx) => cancelCompletedUpload(ctx),
};

const PREPARED: Record<string, (ctx: TestApp, data: AuditData) => Promise<PreparedCall>> = {
  ...WORST_PATH,
  ...BUDGET_SCENARIOS,
};

function importFile(carId: string, rows: number): string {
  const lines = Array.from(
    { length: rows },
    (_, i) => `2024-06-${String(i + 1).padStart(2, '0')},${carId},misc,${10 + i}`
  );
  return ['date,vehicle,category,amount', ...lines].join('\n');
}

const MEMBER_SAVE = 'POST /api/v1/expenses (car-share member)';
const CANCEL_NOTHING_SCHEDULED = 'POST /api/v1/auth/deletion/cancel (nothing scheduled)';
const CURRENCY_CHANGE = 'PUT /api/v1/settings (currency change)';
const CURRENCY_WITH_STORAGE = 'PUT /api/v1/settings (currency change with storage settings)';
const STORAGE_PATCH = { defaults: { vehicle_photos: null }, providerCategories: {} };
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

function sendRawBody(
  ctx: TestApp,
  cookie: string,
  method: string,
  path: string,
  body: Uint8Array
): Promise<Response> {
  const headers = { 'Sec-Fetch-Site': 'same-origin', Cookie: cookie };
  return Promise.resolve(ctx.app.request(path, { method, headers, body }));
}

const traces: Record<string, QueryTrace> = {};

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
    const worst = await PREPARED[key]?.(ctx, data);
    const call = worst?.call ?? swapped;
    const cookie = worst?.cookie ?? (await requestAs(ctx, ctx.user.id)).cookie;
    await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
    await worst?.ready?.();
    const measured: Response[] = [];
    traces[key] = await traceRequest(async () => {
      const target = (typeof worst?.path === 'function' ? worst.path() : worst?.path) ?? path;
      const res = worst?.raw
        ? await sendRawBody(ctx, cookie, method, target, worst.raw)
        : await sendSweepCall(ctx.app, cookie, method, target, call);
      if (worst?.check) measured.push(res.clone() as Response);
      return res;
    }, method === 'GET');
    if (worst?.check) await worst.check(measured.at(-1) as Response);
    if (key !== LANDING) continue;
    await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
    traces[LANDING_CHART] = await traceRequest(
      () => sendSweepCall(ctx.app, cookie, method, `${path}${LANDING_PARAMS}`, call),
      true
    );
  }
  const { cookie } = await requestAs(ctx, ctx.user.id);
  await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
  traces[CANCEL_NOTHING_SCHEDULED] = await traceRequest(
    () => sendSweepCall(ctx.app, cookie, 'POST', '/api/v1/auth/deletion/cancel', {}),
    false
  );
  expect(traces[CANCEL_NOTHING_SCHEDULED]?.status).toBe(200);
  await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
  traces[CURRENCY_CHANGE] = await traceRequest(
    () =>
      sendSweepCall(ctx.app, cookie, 'PUT', '/api/v1/settings', { body: { currencyUnit: 'BHD' } }),
    false
  );
  await seedStorageDestinations(ctx.user.id);
  await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
  traces[CURRENCY_WITH_STORAGE] = await traceRequest(
    () =>
      sendSweepCall(ctx.app, cookie, 'PUT', '/api/v1/settings', {
        body: { currencyUnit: 'JPY', storageConfig: STORAGE_PATCH },
      }),
    false
  );
  traces[CALENDAR_FEED] = await traceCalendarFeed(ctx, data.vehicleIds[1] as string);
  await settlePushDeliveries();
}, 120_000);

afterAll(async () => {
  await stopSheetsInactivityTimers();
  signupConfig.mode = signupModeWas;
  communityConfig.mode = communityModeWas;
  stopReceiptStubs();
  stopOAuthStubs();
  setPushSenderForTest(null);
  sweepConfig(false);
});

afterAll(dropAllRestoreUploadsForTests);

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

test('each scenario route is budgeted at exactly its measured count', () => {
  const unbudgetedScenarios = Object.keys(BUDGET_SCENARIOS).filter((key) => !budgets.routes[key]);
  expect(unbudgetedScenarios, 'these scenario routes have no entry in query-budgets.json').toEqual(
    []
  );
  const unmeasuredScenarios = Object.keys(BUDGET_SCENARIOS).filter((key) => !traces[key]);
  expect(unmeasuredScenarios, 'these scenario routes recorded no measurement').toEqual([]);
  const measured = Object.keys(BUDGET_SCENARIOS).map((key) => [
    key,
    { [DB]: traces[key]?.roundTrips, detached: traces[key]?.detached },
  ]);
  const budgeted = Object.keys(BUDGET_SCENARIOS).map((key) => [
    key,
    { [DB]: budgets.routes[key]?.[DB], detached: budgets.routes[key]?.detached },
  ]);
  expect(measured).toEqual(budgeted);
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
