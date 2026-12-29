import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq, getTableName, is, Table } from 'drizzle-orm';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { appContext } from '../../../app-context';
import * as schema from '../../../db/schema';
import * as sqliteSchema from '../../../db/sqlite/schema';
import { builtInRoleId, shareRoleId } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { uploadZipBackup } from '../../providers/backup-strategies/zip-strategy';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { backupService } from '../../sync/backup-service';
import { purgeAccount } from '../deletion-purge';

const GONE = 'gone-user';
const KEPT = 'kept-user';
const T = new Date(1_767_225_600_000);
const DUE_SECOND = 1_767_830_400;
const PURGE_AT = new Date(DUE_SECOND * 1000);
const ZIP_ON = { enabled: true, folderPath: 'Backups', retentionCount: 5 };

const KEPT_ONLY = new Set([
  'audit_events',
  'community_collector',
  'community_noise_keys',
  'community_refreshes',
  'community_release_members',
  'community_stats',
  'money_unit_migrations',
  'server_invites',
  'server_settings',
  'vehicle_transfers',
]);

const DETACHED: Record<string, Record<string, Record<string, null>>> = {
  audit_events: { 'kept-audit-by-gone': { actor_user_id: null } },
  community_collector: { '1': { added_by: null } },
  driver_backfills: { 'kept-backfill': { created_by: null } },
  expenses: { 'kept-exp-by-gone': { created_by: null } },
  permission_overrides: { 'kept-po-set-by-gone': { set_by: null } },
  role_assignments: { 'kept-ra-granted-by-gone': { granted_by: null } },
  roles: { 'kept-role-authored-by-gone': { owner_user_id: null } },
  server_invites: { 'kept-invite': { created_by: null, used_by: null } },
  server_settings: { '1': { updated_by: null, community_collector_url_by: null } },
  share_notifications: { 'kept-sn': { person_id: null } },
  vehicle_drivers: { 'kept-driver-gone': { user_id: null, created_by: null } },
  vehicle_shares: { 'kept-share': { financials_shown_by: null } },
  vehicle_transfers: {
    'kept-transfer-from-gone': { vehicle_id: null, from_user_id: null },
    'kept-transfer-to-gone': { to_user_id: null },
  },
};

const TAKEN_WITH_ITS_RECORDS: Record<string, string[]> = {
  photos: ['kept-photo-on-gone-car'],
  share_notifications: ['kept-sn-removed-from-gone-car', 'kept-sn-role-on-gone-car'],
  reminder_notifications: ['kept-rn-on-gone-rem'],
};

interface NotificationView {
  id: string;
  vehicleId: string;
  title: string;
  url: string | null;
}

type Row = Record<string, unknown>;
type Snapshot = Record<string, Record<string, Row>>;

function sqliteTables(): SQLiteTable[] {
  return Object.values(sqliteSchema).filter((value: unknown): value is SQLiteTable =>
    is(value, Table)
  );
}

function keyColumns(table: SQLiteTable): string[] {
  const config = getTableConfig(table);
  const composite = config.primaryKeys[0]?.columns.map((column) => column.name);
  return composite ?? config.columns.filter((column) => column.primary).map((c) => c.name);
}

function setNullUserColumns(): string[] {
  return sqliteTables().flatMap((table) =>
    getTableConfig(table)
      .foreignKeys.filter(
        (fk) => fk.onDelete === 'set null' && getTableName(fk.reference().foreignTable) === 'users'
      )
      .flatMap((fk) => fk.reference().columns.map((c) => `${getTableName(table)}.${c.name}`))
  );
}

const isGone = (key: string) => key.startsWith('gone');

let ctx: TestApp;
const buckets = new Map<string, FakeStorageProvider>();
let createInstance: { mockRestore: () => void };

async function snapshot(): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const table of sqliteTables()) {
    const name = getTableName(table);
    const columns = keyColumns(table);
    const rows = await ctx.sql.all<Row>(`SELECT * FROM "${name}"`);
    out[name] = Object.fromEntries(
      rows.map((row) => [columns.map((c) => String(row[c])).join('|'), row])
    );
  }
  return out;
}

async function seedAccounts(): Promise<void> {
  const db = appContext().asyncDb;
  await db.insert(schema.users).values({
    id: GONE,
    email: 'gone@test.invalid',
    displayName: 'Leaving',
    deletionRequestedAt: new Date((DUE_SECOND - 604_800) * 1000),
    deletionDueAt: new Date(DUE_SECOND * 1000),
  });
  await db.insert(schema.vehicles).values([
    { id: 'gone-car', userId: GONE, make: 'VW', model: 'Up', year: 2019 },
    { id: 'kept-car', userId: KEPT, make: 'Kia', model: 'Ceed', year: 2021 },
  ]);
  await db.insert(schema.vehicleDrivers).values([
    { id: 'gone-driver', vehicleId: 'gone-car', name: 'Me', userId: GONE },
    { id: 'kept-driver', vehicleId: 'kept-car', name: 'Owner', userId: KEPT },
    {
      id: 'kept-driver-gone',
      vehicleId: 'kept-car',
      name: 'Friend',
      userId: GONE,
      createdBy: GONE,
    },
  ]);
  await db.insert(schema.driverBackfills).values([
    { id: 'gone-backfill', vehicleId: 'gone-car', mode: 'all', entries: [], createdBy: GONE },
    { id: 'kept-backfill', vehicleId: 'kept-car', mode: 'all', entries: [], createdBy: GONE },
  ]);
  await db.insert(schema.vehicleFinancing).values(
    ['gone', 'kept'].map((who) => ({
      id: `${who}-fin`,
      vehicleId: `${who}-car`,
      provider: 'Bank',
      originalAmount: 1_000_000,
      termMonths: 48,
      startDate: T,
      paymentAmount: 25_000,
    }))
  );
}

async function seedInsurance(): Promise<void> {
  const db = appContext().asyncDb;
  for (const who of ['gone', 'kept']) {
    await db.insert(schema.insurancePolicies).values({
      id: `${who}-policy`,
      userId: who === 'gone' ? GONE : KEPT,
      company: 'Insurer',
    });
    await db
      .insert(schema.insurancePolicyDrivers)
      .values({ id: `${who}-pdriver`, policyId: `${who}-policy`, name: 'Driver' });
    await db.insert(schema.insuranceTerms).values({
      id: `${who}-term`,
      policyId: `${who}-policy`,
      startDate: T,
      endDate: new Date(T.getTime() + 31_536_000_000),
    });
    await db
      .insert(schema.insuranceTermVehicles)
      .values({ termId: `${who}-term`, vehicleId: `${who}-car` });
    await db
      .insert(schema.insuranceCoverages)
      .values({ id: `${who}-cov`, termId: `${who}-term`, code: 'bi' });
    await db
      .insert(schema.insuranceTermDiscounts)
      .values({ id: `${who}-disc`, termId: `${who}-term`, label: 'Safe driver' });
    await db.insert(schema.insuranceClaims).values({
      id: `${who}-claim`,
      policyId: `${who}-policy`,
      claimDate: T,
      claimType: 'collision',
    });
  }
}

async function seedLogs(): Promise<void> {
  const db = appContext().asyncDb;
  const expense = { category: 'fuel', date: T, expenseAmount: 4200 };
  await db.insert(schema.expenses).values([
    { id: 'gone-exp', vehicleId: 'gone-car', userId: GONE, ...expense },
    { id: 'kept-exp', vehicleId: 'kept-car', userId: KEPT, ...expense },
    { id: 'kept-exp-by-gone', vehicleId: 'kept-car', userId: KEPT, createdBy: GONE, ...expense },
  ]);
  for (const who of ['gone', 'kept']) {
    const userId = who === 'gone' ? GONE : KEPT;
    const vehicleId = `${who}-car`;
    await db
      .insert(schema.odometerEntries)
      .values({ id: `${who}-odo`, vehicleId, userId, odometer: 1000, recordedAt: T });
    await db.insert(schema.trips).values({
      id: `${who}-trip`,
      vehicleId,
      userId,
      startOdometer: 1000,
      endOdometer: 1010,
      purpose: 'business',
      tripDate: T,
    });
    await db.insert(schema.tripDrafts).values({
      id: `${who}-draft`,
      vehicleId,
      userId,
      startOdometer: 1010,
      purpose: 'personal',
      startedAt: T,
    });
    await db.insert(schema.tripCheckins).values({
      id: `${who}-checkin`,
      vehicleId,
      userId,
      tripId: `${who}-draft`,
      recordedAt: T,
      latE6: 52_000_000,
      lngE6: 4_000_000,
      locPrecision: 'exact',
      kind: 'manual',
    });
    await db.insert(schema.reminders).values({
      id: `${who}-rem`,
      userId,
      name: 'Service',
      type: 'maintenance',
      frequency: 'yearly',
      startDate: T,
    });
    await db.insert(schema.reminderVehicles).values({ reminderId: `${who}-rem`, vehicleId });
    await db.insert(schema.reminderNotifications).values({
      id: `${who}-rn`,
      reminderId: `${who}-rem`,
      userId,
      dueDate: T,
    });
  }
  await db.insert(schema.reminderNotifications).values({
    id: 'kept-rn-on-gone-rem',
    reminderId: 'gone-rem',
    userId: KEPT,
    dueDate: T,
  });
}

async function seedStorage(): Promise<void> {
  const db = appContext().asyncDb;
  await db.insert(schema.userProviders).values([
    {
      id: 'gone-auth',
      userId: GONE,
      domain: 'auth',
      providerType: 'github',
      providerAccountId: 'gone-gh',
      displayName: 'GitHub',
      credentials: '',
    },
    ...['gone', 'kept'].map((who) => ({
      id: `${who}-storage`,
      userId: who === 'gone' ? GONE : KEPT,
      domain: 'storage',
      providerType: 's3',
      displayName: 'Bucket',
      credentials: '',
      config: { endpoint: 'https://s3.example.com', bucket: 'b', providerRootPath: 'VROOM' },
    })),
  ]);
  for (const who of ['gone', 'kept']) {
    await db.insert(schema.photos).values({
      id: `${who}-photo`,
      userId: who === 'gone' ? GONE : KEPT,
      entityType: 'vehicle',
      entityId: `${who}-car`,
      fileName: 'a.jpg',
      mimeType: 'image/jpeg',
      fileSize: 3,
    });
    await db.insert(schema.photoRefs).values({
      id: `${who}-ref`,
      photoId: `${who}-photo`,
      providerId: `${who}-storage`,
      storageRef: `VROOM/${who}.jpg`,
      status: 'active',
    });
  }
  await db.insert(schema.photos).values({
    id: 'kept-photo-on-gone-car',
    userId: KEPT,
    entityType: 'vehicle',
    entityId: 'gone-car',
    fileName: 'b.jpg',
    mimeType: 'image/jpeg',
    fileSize: 3,
  });
  await db.insert(schema.vehicleTransfers).values([
    {
      id: 'kept-transfer-from-gone',
      vehicleId: 'gone-car',
      vehicleName: 'Up',
      fromUserId: GONE,
      toUserId: KEPT,
      status: 'declined',
      copyPhotos: true,
      expiresAt: T,
    },
    {
      id: 'kept-transfer-to-gone',
      vehicleId: 'kept-car',
      vehicleName: 'Ceed',
      fromUserId: KEPT,
      toUserId: GONE,
      status: 'declined',
      copyPhotos: true,
      expiresAt: T,
    },
  ]);
  await db.insert(schema.photoHandOvers).values([
    { refId: 'gone-ref', transferId: 'kept-transfer-from-gone' },
    { refId: 'kept-ref', transferId: 'kept-transfer-to-gone' },
  ]);
}

async function seedSharing(): Promise<void> {
  const db = appContext().asyncDb;
  await db.insert(schema.vehicleShares).values([
    {
      id: 'gone-share-on-kept-car',
      vehicleId: 'kept-car',
      ownerId: KEPT,
      sharedWithId: GONE,
      level: 'editor',
      status: 'accepted',
    },
    {
      id: 'kept-share',
      vehicleId: 'kept-car',
      ownerId: KEPT,
      invitedEmail: 'friend@test.invalid',
      level: 'viewer',
      status: 'pending',
      financialsShownBy: GONE,
    },
  ]);
  await db.insert(schema.shareNotifications).values([
    { id: 'gone-sn', userId: GONE, vehicleId: 'kept-car', kind: 'invited', vehicleName: 'Ceed' },
    {
      id: 'kept-sn',
      userId: KEPT,
      vehicleId: 'kept-car',
      kind: 'accepted',
      vehicleName: 'Ceed',
      personId: GONE,
    },
    {
      id: 'kept-sn-removed-from-gone-car',
      userId: KEPT,
      vehicleId: 'gone-car',
      kind: 'removed',
      vehicleName: 'Up',
      personId: GONE,
    },
    {
      id: 'kept-sn-role-on-gone-car',
      userId: KEPT,
      vehicleId: 'gone-car',
      kind: 'role_changed',
      vehicleName: 'Up',
      level: 'viewer',
    },
  ]);
  await db
    .insert(schema.users)
    .values({ id: 'kept-leaver', email: 'kept-leaver@test.invalid', displayName: 'Other' });
  await db.insert(schema.deletionStorageNotices).values([
    { id: 'gone-dsn', recipientId: KEPT, leaverId: GONE, photoCount: 2, dueAt: PURGE_AT },
    { id: 'kept-dsn', recipientId: KEPT, leaverId: 'kept-leaver', photoCount: 1, dueAt: T },
  ]);
  await db.insert(schema.roles).values([
    { id: 'gone-role', scope: 'vehicle', name: 'Helper', ownerUserId: GONE },
    { id: 'kept-role-authored-by-gone', scope: 'server', name: 'Auditor', ownerUserId: GONE },
  ]);
  await db.insert(schema.rolePermissions).values([
    { roleId: 'gone-role', permission: 'vehicle.read' },
    { roleId: 'kept-role-authored-by-gone', permission: 'server.audit.read' },
  ]);
  await db.insert(schema.roleAssignments).values([
    { id: 'gone-ra-server', userId: GONE, roleId: builtInRoleId('member') },
    {
      id: 'gone-ra-on-kept-car',
      userId: GONE,
      roleId: shareRoleId('editor'),
      scopeId: 'kept-car',
      grantedBy: KEPT,
    },
    {
      id: 'gone-ra-own-role',
      userId: GONE,
      roleId: 'gone-role',
      scopeId: 'gone-car',
    },
    {
      id: 'kept-ra-granted-by-gone',
      userId: KEPT,
      roleId: shareRoleId('viewer'),
      scopeId: 'kept-car',
      grantedBy: GONE,
    },
    { id: 'kept-ra-authored', userId: KEPT, roleId: 'kept-role-authored-by-gone' },
  ]);
  await db.insert(schema.permissionOverrides).values([
    { id: 'gone-po', userId: GONE, scope: 'server', permission: 'server.ai.use', effect: 'deny' },
    {
      id: 'kept-po-set-by-gone',
      userId: KEPT,
      scope: 'vehicle',
      scopeId: 'kept-car',
      permission: 'vehicle.read',
      effect: 'allow',
      setBy: GONE,
    },
  ]);
}

async function seedAccountState(): Promise<void> {
  const db = appContext().asyncDb;
  for (const who of ['gone', 'kept']) {
    const userId = who === 'gone' ? GONE : KEPT;
    await db
      .insert(schema.userPreferences)
      .values({ userId, backupConfig: { providers: { [`${who}-storage`]: ZIP_ON } } })
      .onConflictDoNothing();
    await db.insert(schema.syncState).values({ userId, lastSyncDate: T });
    await db
      .insert(schema.accountEvents)
      .values({ id: `${who}-acct-ev`, userId, kind: 'signed_in_new_browser', occurredAt: 1 });
    await db.insert(schema.calendarFeeds).values({
      id: `${who}-cf`,
      userId,
      tokenHash: `${who}-hash`,
      options: { reminders: true, insurance: true, loans: true, vehicleNames: true, amounts: true },
    });
    await db.insert(schema.pushSubscriptions).values({
      id: `${who}-push`,
      userId,
      endpoint: `https://push.test.invalid/${who}`,
      p256dh: `${who}-p256dh`,
      auth: `${who}-auth`,
    });
    await db.insert(schema.serverAiUsage).values({ userId, month: '2026-01', requests: 3 });
  }
  await db.insert(schema.sessions).values({ id: 'gone-session', userId: GONE, expiresAt: 1 });
  await db.insert(schema.auditEvents).values({
    id: 'kept-audit-by-gone',
    occurredAt: 1,
    actorUserId: GONE,
    actorKind: 'user',
    action: 'account.deletion_scheduled',
    targetType: 'user',
    targetId: GONE,
  });
}

async function seedServerState(): Promise<void> {
  const db = appContext().asyncDb;
  await db
    .update(schema.serverSettings)
    .set({ updatedBy: GONE, communityCollectorUrlBy: GONE })
    .where(eq(schema.serverSettings.id, 1));
  await db.insert(schema.serverInvites).values({
    id: 'kept-invite',
    email: 'invitee@test.invalid',
    expiresAt: T,
    createdBy: GONE,
    usedBy: GONE,
  });
  await db.insert(schema.communityCollector).values({
    id: 1,
    url: 'https://collector.test.invalid',
    privateKey: ['kept', 'collector'].join('-'),
    keyId: 'kept-collector-id',
    addedBy: GONE,
  });
  await db.insert(schema.communityStats).values({
    id: 'kept-cs',
    scope: 'kept-scope',
    metric: 'fuel',
    bucketKey: 'b',
    unit: 'l',
    nPublished: 5,
    mean: 1.5,
    computedAt: T,
    schemaVersion: 1,
  });
  await db.insert(schema.communityRefreshes).values({ scope: 'kept-scope', refreshedAt: T });
  await db.insert(schema.communityNoiseKeys).values({ scope: 'kept-scope', noiseKey: 'n' });
  await db
    .insert(schema.communityReleaseMembers)
    .values({ scope: 'kept-scope', bucketKey: 'b', memberTag: 'kept-tag' });
  await db
    .insert(schema.moneyUnitMigrations)
    .values({ name: 'kept-migration' })
    .onConflictDoNothing();
}

function expectedAfter(before: Snapshot): Snapshot {
  const out: Snapshot = {};
  for (const [table, rows] of Object.entries(before)) {
    out[table] = {};
    for (const [key, row] of Object.entries(rows)) {
      if (isGone(key) || TAKEN_WITH_ITS_RECORDS[table]?.includes(key)) continue;
      out[table][key] = { ...row, ...DETACHED[table]?.[key] };
    }
  }
  return out;
}

beforeEach(async () => {
  ctx = await createTestApp({ id: KEPT });
  buckets.clear();
  createInstance = spyOn(getStorageProviderRegistry(), 'createProviderInstance').mockImplementation(
    async (row) => {
      const bucket = buckets.get(row.id) ?? new FakeStorageProvider();
      buckets.set(row.id, bucket);
      return bucket;
    }
  );
  await seedAccounts();
  await seedInsurance();
  await seedLogs();
  await seedStorage();
  await seedSharing();
  await seedAccountState();
  await seedServerState();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  createInstance.mockRestore();
  ctx.close();
});

describe('purging an account touches every table it has rows in', () => {
  test('every table holds a row of the leaving account and a row of a bystander', async () => {
    const before = await snapshot();
    const missing = Object.entries(before).flatMap(([table, rows]) => {
      const keys = Object.keys(rows);
      const gaps: string[] = [];
      if (!keys.some((key) => !isGone(key))) gaps.push(`${table}: no bystander row`);
      if (!KEPT_ONLY.has(table) && !keys.some(isGone)) gaps.push(`${table}: no leaving row`);
      return gaps;
    });
    expect(missing).toEqual([]);
    expect(Object.keys(before).length).toBeGreaterThan(40);
  });

  test('every link to a user that outlives the account is listed as detached', () => {
    const listed = Object.entries(DETACHED).flatMap(([table, rows]) =>
      Object.values(rows).flatMap((columns) => Object.keys(columns).map((c) => `${table}.${c}`))
    );
    const detachable = setNullUserColumns();
    expect(detachable.filter((column) => !listed.includes(column))).toEqual([]);
  });

  test('the leaving rows go, bystander rows stay as they were apart from the detached links', async () => {
    const before = await snapshot();
    expect(await purgeAccount(GONE, PURGE_AT)).toBe('purged');
    const after = await snapshot();

    const audits = Object.entries(after.audit_events ?? {});
    const deleted = audits.filter(([, row]) => row.action === 'account.deleted');
    expect(deleted.map(([, row]) => [row.target_id, row.actor_user_id, row.actor_kind])).toEqual([
      [GONE, null, 'system'],
    ]);
    for (const [key] of deleted) delete after.audit_events?.[key];

    const attributed = after.expenses?.['kept-exp-by-gone'];
    expect(Number(attributed?.created_by_deleted_at)).toBe(DUE_SECOND);
    const expected = expectedAfter(before);
    const keptExpense = expected.expenses?.['kept-exp-by-gone'];
    expect(Number(attributed?.updated_at)).toBeGreaterThan(Number(keptExpense?.updated_at));
    if (keptExpense) {
      keptExpense.created_by_deleted_at = attributed?.created_by_deleted_at;
      keptExpense.updated_at = attributed?.updated_at;
    }

    expect(after).toEqual(expected);
  });

  test("a photo row naming the leaving account on a bystander's car blocks the purge, and every row stays as it was", async () => {
    await appContext().asyncDb.insert(schema.photos).values({
      id: 'kept-photo-named-gone',
      userId: GONE,
      entityType: 'vehicle',
      entityId: 'kept-car',
      fileName: 'c.jpg',
      mimeType: 'image/jpeg',
      fileSize: 3,
    });
    const before = await snapshot();
    expect(await purgeAccount(GONE, PURGE_AT)).toBe('photos_elsewhere');
    expect(await snapshot()).toEqual(before);
  });

  test("the server's AI provider at the leaving account's provider blocks the purge, and every row stays as it was", async () => {
    const db = appContext().asyncDb;
    await db.insert(schema.userProviders).values({
      id: 'gone-llm',
      userId: GONE,
      domain: 'llm',
      providerType: 'openai',
      displayName: 'AI',
      credentials: '',
    });
    await db
      .update(schema.serverSettings)
      .set({ aiLlmProviderId: 'gone-llm' })
      .where(eq(schema.serverSettings.id, 1));
    const before = await snapshot();
    expect(await purgeAccount(GONE, PURGE_AT)).toBe('server_ai_provider');
    expect(await snapshot()).toEqual(before);
  });

  test("a bystander's notifications about the leaving account's cars and reminders go with them, and the feeds keep their shape", async () => {
    const storedIds = async () =>
      (
        await ctx.sql.all<{ id: string }>(
          'SELECT id FROM share_notifications WHERE user_id = ? UNION ALL SELECT id FROM reminder_notifications WHERE user_id = ? ORDER BY id',
          [KEPT, KEPT]
        )
      ).map((row) => row.id);
    const storedBefore = await storedIds();
    expect(storedBefore).toEqual(
      expect.arrayContaining([
        'kept-rn-on-gone-rem',
        'kept-sn-removed-from-gone-car',
        'kept-sn-role-on-gone-car',
      ])
    );

    expect(await purgeAccount(GONE, PURGE_AT)).toBe('purged');

    const takenWith = [
      ...(TAKEN_WITH_ITS_RECORDS.share_notifications ?? []),
      ...(TAKEN_WITH_ITS_RECORDS.reminder_notifications ?? []),
    ];
    expect(await storedIds()).toEqual(storedBefore.filter((id) => !takenWith.includes(id)));
    const shares = await ctx.authed('GET', '/api/v1/shares/notifications');
    expect(shares.status).toBe(200);
    const listed = (await json<DataEnvelope<NotificationView[]>>(shares)).data;
    expect(listed.map(({ id }) => id)).toEqual(['kept-sn']);
    for (const n of listed) {
      expect(typeof n.vehicleId).toBe('string');
      expect(n.url).toBe(`/vehicles/${n.vehicleId}?tab=people`);
    }
    const feed = await ctx.authed('GET', '/api/v1/reminders/notifications');
    expect(feed.status).toBe(200);
    const reminderFeed = (await json<DataEnvelope<{ id: string; reminderId: string }[]>>(feed))
      .data;
    expect(reminderFeed.map(({ id }) => id)).toEqual(['kept-rn']);
    for (const n of reminderFeed) expect(typeof n.reminderId).toBe('string');
  });

  test("backups in the leaving account's own storage stay byte for byte", async () => {
    const [providerRow] = await appContext()
      .asyncDb.select()
      .from(schema.userProviders)
      .where(eq(schema.userProviders.id, 'gone-storage'));
    if (!providerRow) throw new Error('missing storage row');
    const backup = await backupService.exportAsZip(GONE);
    expect((await backupService.parseZipBackup(backup)).metadata.userId).toBe(GONE);
    const written = await uploadZipBackup(
      {
        userId: GONE,
        displayName: 'Leaving',
        providerId: 'gone-storage',
        providerRow,
        decryptedCredentials: {},
        providerConfig: ZIP_ON,
        zipBuffer: backup,
      },
      () => getStorageProviderRegistry().getProvider('gone-storage', GONE)
    );
    expect(written.success, written.message).toBe(true);
    const seen = await backupService.listBackups(GONE, 'gone-storage');
    expect(seen.map((backup) => backup.fileName)).toEqual([
      expect.stringMatching(/^vroom-backup-.*\.zip$/),
    ]);
    const bucket = buckets.get('gone-storage') as FakeStorageProvider;
    const listed = await bucket.list('VROOM/Backups');
    expect(listed.map((file) => file.key)).toEqual(seen.map((backup) => backup.fileRef));
    const deletes = spyOn(FakeStorageProvider.prototype, 'delete');
    const uploads = spyOn(FakeStorageProvider.prototype, 'upload');
    try {
      expect(await purgeAccount(GONE, PURGE_AT)).toBe('purged');
      expect(deletes).not.toHaveBeenCalled();
      expect(uploads).not.toHaveBeenCalled();
    } finally {
      deletes.mockRestore();
      uploads.mockRestore();
    }
    expect(await bucket.list('VROOM/Backups')).toEqual(listed);
    const bytes = await bucket.download({ providerType: 's3', externalId: seen[0]?.fileRef ?? '' });
    expect(Buffer.compare(bytes, backup)).toBe(0);
  });
});
