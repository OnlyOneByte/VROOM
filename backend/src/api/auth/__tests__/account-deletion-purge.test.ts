import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { getTableName, is, Table } from 'drizzle-orm';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { CONFIG } from '../../../config';
import * as schema from '../../../db/sqlite/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { seedSweepRecords } from '../../../test-helpers/sweep-records';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { DELETION_GRACE_DAYS, purgeAccount, purgeDueAccountDeletions } from '../deletion';

type Row = Record<string, unknown>;
type Fate = 'account' | 'server';

const ACCOUNT_CAR = 'purge-alice-car';
const BYSTANDER_CAR = 'purge-bob-car';
const GRACE_MS = DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000;

const TABLE_FATES: Record<string, Fate> = {
  account_events: 'account',
  audit_events: 'account',
  calendar_feeds: 'account',
  community_collector: 'server',
  community_noise_keys: 'server',
  community_refreshes: 'server',
  community_release_members: 'server',
  community_stats: 'server',
  driver_backfills: 'account',
  expenses: 'account',
  insurance_claims: 'account',
  insurance_coverages: 'account',
  insurance_policies: 'account',
  insurance_policy_drivers: 'account',
  insurance_term_discounts: 'account',
  insurance_term_vehicles: 'account',
  insurance_terms: 'account',
  money_unit_migrations: 'server',
  odometer_entries: 'account',
  permission_overrides: 'account',
  photo_hand_overs: 'account',
  photo_refs: 'account',
  photos: 'account',
  push_subscriptions: 'account',
  reminder_notifications: 'account',
  reminder_vehicles: 'account',
  reminders: 'account',
  role_assignments: 'account',
  role_permissions: 'account',
  roles: 'account',
  server_ai_usage: 'account',
  server_invites: 'account',
  server_settings: 'server',
  sessions: 'account',
  share_notifications: 'account',
  sync_state: 'account',
  trip_checkins: 'account',
  trip_drafts: 'account',
  trips: 'account',
  user_preferences: 'account',
  user_providers: 'account',
  users: 'account',
  vehicle_drivers: 'account',
  vehicle_financing: 'account',
  vehicle_shares: 'account',
  vehicle_transfers: 'account',
  vehicles: 'account',
};

const schemaTables = (Object.values(schema) as unknown[]).filter((value): value is SQLiteTable =>
  is(value, Table)
);

const keyOf = (row: Row, columns: readonly string[]) =>
  columns.some((column) => row[column] === null || row[column] === undefined)
    ? null
    : JSON.stringify(columns.map((column) => String(row[column])));

const canonical = (row: Row) =>
  JSON.stringify(
    Object.keys(row)
      .sort()
      .map((key) => [key, row[key] === null || row[key] === undefined ? null : String(row[key])])
  );

let ctx: TestApp;
let bob: Invitee;
let carol: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  bob = await createInvitee(ctx, 'purge-bob');
  carol = await createInvitee(ctx, 'purge-carol');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  ctx.close();
});

async function snapshot(): Promise<Map<string, Row[]>> {
  const rows = new Map<string, Row[]>();
  for (const table of schemaTables) {
    const name = getTableName(table);
    rows.set(name, await ctx.sql.all<Row>(`SELECT * FROM "${name}"`));
  }
  return rows;
}

interface Expected {
  removed: Map<string, Set<number>>;
  nulled: Map<string, Map<number, Set<string>>>;
}

function markCascade(before: Map<string, Row[]>, expected: Expected, table: SQLiteTable): boolean {
  const name = getTableName(table);
  const rows = before.get(name) ?? [];
  const removed = expected.removed.get(name) ?? new Set<number>();
  let changed = false;
  for (const fk of getTableConfig(table).foreignKeys) {
    const ref = fk.reference();
    const parent = getTableName(ref.foreignTable);
    const parentRemoved = expected.removed.get(parent) ?? new Set<number>();
    const parentRows = before.get(parent) ?? [];
    const keys = new Set(
      [...parentRemoved].map((i) =>
        keyOf(
          parentRows[i] as Row,
          ref.foreignColumns.map((c) => c.name)
        )
      )
    );
    const columns = ref.columns.map((c) => c.name);
    rows.forEach((row, i) => {
      if (removed.has(i) || !keys.has(keyOf(row, columns))) return;
      if (fk.onDelete === 'cascade') {
        removed.add(i);
        changed = true;
        return;
      }
      expect(fk.onDelete, `${name}.${columns.join(',')} must not block the purge`).toBe('set null');
      const nulled = expected.nulled.get(name) ?? new Map<number, Set<string>>();
      const cols = nulled.get(i) ?? new Set<string>();
      for (const column of columns) cols.add(column);
      nulled.set(i, cols);
      expected.nulled.set(name, nulled);
    });
  }
  expected.removed.set(name, removed);
  return changed;
}

function expectedAfterPurge(before: Map<string, Row[]>, userId: string): Expected {
  const users = before.get('users') ?? [];
  const expected: Expected = {
    removed: new Map([['users', new Set([users.findIndex((row) => row.id === userId)])]]),
    nulled: new Map(),
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const table of schemaTables) {
      if (markCascade(before, expected, table)) changed = true;
    }
  }
  return expected;
}

function survivorsOf(before: Map<string, Row[]>, expected: Expected, name: string): string[] {
  const removed = expected.removed.get(name) ?? new Set<number>();
  const nulled = expected.nulled.get(name) ?? new Map<number, Set<string>>();
  return (before.get(name) ?? [])
    .flatMap((row, i) => {
      if (removed.has(i)) return [];
      const copy = { ...row };
      for (const column of nulled.get(i) ?? []) copy[column] = null;
      if (name === 'expenses' && nulled.get(i)?.has('created_by')) {
        copy.created_by_former_member = 1;
        copy.updated_at = MOVED;
      }
      return [canonical(copy)];
    })
    .sort();
}

const MOVED = 'moved forward';

function markMovedStamps(before: Map<string, Row[]>, after: Map<string, Row[]>): void {
  const earlier = new Map((before.get('expenses') ?? []).map((row) => [row.id, row.updated_at]));
  for (const row of after.get('expenses') ?? []) {
    if (Number(row.created_by_former_member) !== 1) continue;
    expect(Number(row.updated_at)).toBeGreaterThan(Number(earlier.get(row.id)));
    row.updated_at = MOVED;
  }
}

function takeCompletion(after: Map<string, Row[]>, userId: string) {
  const rows = after.get('audit_events') ?? [];
  const completion = (row: Row) =>
    row.action === 'account.deletion_completed' && row.target_id === userId;
  after.set(
    'audit_events',
    rows.filter((row) => !completion(row))
  );
  return rows.filter(completion).map((row) => ({
    actor: row.actor_user_id,
    kind: row.actor_kind,
    type: row.target_type,
    details: row.details,
  }));
}

function expectNoMention(name: string, rows: Row[], userId: string): void {
  for (const row of rows) {
    const { target_id: _auditTarget, ...rest } = name === 'audit_events' ? row : { ...row };
    expect(Object.values(rest), `${name} still names the deleted account`).not.toContain(userId);
  }
}

async function seedBothAccounts(): Promise<void> {
  await seedCar(ctx, ACCOUNT_CAR);
  await seedSweepRecords(ctx, ACCOUNT_CAR, carol.id);
  await ctx.sql.run('DELETE FROM vehicle_shares WHERE owner_id = ?', [ctx.user.id]);
  await seedCar(ctx, BYSTANDER_CAR, bob.id);
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES ('purge-membership', ?, ?, ?, 'editor', 'accepted')",
    [BYSTANDER_CAR, bob.id, ctx.user.id]
  );
  for (const [id, createdBy] of [
    ['purge-bob-own', bob.id],
    ['purge-alice-on-bob', ctx.user.id],
  ] as const) {
    await ctx.sql.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount) VALUES (?, ?, ?, ?, 'fuel', 1767225600, 4200)",
      [id, BYSTANDER_CAR, bob.id, createdBy]
    );
  }
  await ctx.sql.run(
    "INSERT INTO insurance_policies (id, user_id, company) VALUES ('purge-bob-policy', ?, 'Mutual')",
    [bob.id]
  );
  for (const [id, userId] of [
    ['purge-alice-signin', ctx.user.id],
    ['purge-bob-signin', bob.id],
  ] as const) {
    await ctx.sql.run(
      "INSERT INTO account_events (id, user_id, kind, occurred_at) VALUES (?, ?, 'signed_in', 1767225600)",
      [id, userId]
    );
  }
}

async function schedule(): Promise<number> {
  const res = await ctx.authed('POST', '/api/v1/auth/deletion', { confirm: 'DELETE' });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json<DataEnvelope<{ purgeAt: number }>>(res)).data.purgeAt;
}

describe('the hard delete across every table', () => {
  test('every schema table has a known fate', () => {
    expect(Object.keys(TABLE_FATES).sort()).toEqual(schemaTables.map(getTableName).sort());
  });

  test('removes exactly what the account owns and leaves everyone else unchanged', async () => {
    await seedBothAccounts();
    const purgeAt = await schedule();
    const before = await snapshot();
    const expected = expectedAfterPurge(before, ctx.user.id);

    expect(await purgeDueAccountDeletions(new Date(purgeAt * 1000))).toBe(1);
    const after = await snapshot();

    markMovedStamps(before, after);
    expect(takeCompletion(after, ctx.user.id)).toEqual([
      { actor: null, kind: 'system', type: 'user', details: null },
    ]);

    for (const table of schemaTables) {
      const name = getTableName(table);
      const actual = (after.get(name) ?? []).map(canonical).sort();
      expect(actual, name).toEqual(survivorsOf(before, expected, name));
      if (TABLE_FATES[name] === 'server') {
        expect(actual, name).toEqual((before.get(name) ?? []).map(canonical).sort());
      }
      expectNoMention(name, after.get(name) ?? [], ctx.user.id);
    }
    const removedTables = [...expected.removed]
      .filter(([, rows]) => rows.size > 0)
      .map(([name]) => name)
      .sort();
    expect(removedTables).toEqual([
      'account_events',
      'driver_backfills',
      'expenses',
      'insurance_claims',
      'insurance_coverages',
      'insurance_policies',
      'insurance_term_vehicles',
      'insurance_terms',
      'odometer_entries',
      'photo_refs',
      'photos',
      'reminder_notifications',
      'reminder_vehicles',
      'reminders',
      'role_assignments',
      'roles',
      'share_notifications',
      'trip_drafts',
      'trips',
      'user_preferences',
      'user_providers',
      'users',
      'vehicle_drivers',
      'vehicle_financing',
      'vehicle_shares',
      'vehicles',
    ]);
    expect(
      await ctx.sql.all(
        "SELECT user_id, expense_amount, created_by, created_by_former_member AS former FROM expenses WHERE id IN ('purge-alice-on-bob', 'purge-bob-own') ORDER BY id"
      )
    ).toEqual([
      { user_id: bob.id, expense_amount: 4200, created_by: null, former: 1 },
      { user_id: bob.id, expense_amount: 4200, created_by: bob.id, former: 0 },
    ]);
  });
});

describe('the account owner’s own storage', () => {
  let previousFake: boolean;
  const fakeConfig = CONFIG as { allowFakeStorageProvider: boolean };

  beforeEach(() => {
    previousFake = fakeConfig.allowFakeStorageProvider;
    fakeConfig.allowFakeStorageProvider = true;
  });

  afterEach(() => {
    fakeConfig.allowFakeStorageProvider = previousFake;
  });

  async function connectStorage(userId: string, providerId: string): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status) VALUES (?, ?, 'storage', 'fake', 'Fake', '', ?, 'active')",
      [providerId, userId, JSON.stringify({ providerRootPath: 'VROOM' })]
    );
    const storage = JSON.stringify({
      defaults: { vehicle_photos: providerId },
      providerCategories: {
        [providerId]: { vehicle_photos: { enabled: true, folderPath: 'Cars' } },
      },
    });
    await ctx.sql.run(
      'INSERT INTO user_preferences (user_id, storage_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET storage_config = excluded.storage_config',
      [userId, storage]
    );
  }

  test('keeps the backups in it', async () => {
    const providerId = `purge-backups-${crypto.randomUUID()}`;
    await connectStorage(ctx.user.id, providerId);
    const store = await getStorageProviderRegistry().getProvider(providerId, ctx.user.id);
    await store.upload({
      buffer: Buffer.from('backup-bytes'),
      fileName: 'vroom-backup.zip',
      mimeType: 'application/zip',
      entityType: 'backup',
      entityId: ctx.user.id,
      pathHint: 'VROOM/Backups',
      rawPath: 'VROOM/Backups',
    });
    const deletes = spyOn(FakeStorageProvider.prototype, 'delete');
    try {
      const purgeAt = await schedule();
      expect(await purgeDueAccountDeletions(new Date(purgeAt * 1000))).toBe(1);
      expect(deletes).not.toHaveBeenCalled();
      expect((await store.list('VROOM/Backups')).map((file) => file.name)).toEqual([
        'vroom-backup.zip',
      ]);
    } finally {
      deletes.mockRestore();
    }
  });

  test('waits while a handed-over car’s photos are still read from it', async () => {
    const mine = `purge-mine-${crypto.randomUUID()}`;
    const theirs = `purge-theirs-${crypto.randomUUID()}`;
    await seedCar(ctx, ACCOUNT_CAR);
    await shareCar(ctx, ACCOUNT_CAR, bob, 'editor');
    await connectStorage(ctx.user.id, mine);
    await connectStorage(bob.id, theirs);
    const store = await getStorageProviderRegistry().getProvider(mine, ctx.user.id);
    const stored = await store.upload({
      buffer: Buffer.from('car-photo'),
      fileName: 'car.jpg',
      mimeType: 'image/jpeg',
      entityType: 'vehicle',
      entityId: ACCOUNT_CAR,
      pathHint: 'VROOM/Cars',
    });
    await ctx.sql.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('purge-photo', ?, 'vehicle', ?, 'car.jpg', 'image/jpeg', 9)",
      [ctx.user.id, ACCOUNT_CAR]
    );
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('purge-ref', 'purge-photo', ?, ?, 'active')",
      [mine, stored.externalId]
    );
    const offer = await ctx.authed('POST', '/api/v1/transfers', {
      vehicleId: ACCOUNT_CAR,
      toUserId: bob.id,
      copyPhotos: true,
    });
    expect(offer.status, await offer.clone().text()).toBe(201);
    const offerId = (await json<DataEnvelope<{ id: string }>>(offer)).data.id;
    const accepted = await bob.request('POST', `/api/v1/transfers/${offerId}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);

    const purgeAt = await schedule();
    const due = new Date(purgeAt * 1000 + GRACE_MS);
    expect(await purgeAccount(ctx.user.id, due)).toBe('photos_handed_over');
    const thumbnail = () =>
      bob.request('GET', `/api/v1/photos/vehicle/${ACCOUNT_CAR}/purge-photo/thumbnail`);
    expect((await thumbnail()).status).toBe(200);

    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('purge-copy', 'purge-photo', ?, 'copied/car.jpg', 'active')",
      [theirs]
    );
    expect(await purgeAccount(ctx.user.id, due)).toBe('purged');
    expect(await ctx.sql.get("SELECT user_id FROM photos WHERE id = 'purge-photo'")).toEqual({
      user_id: bob.id,
    });
  });
});
