import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigration,
  applyMigrationsUpTo,
  countRows,
  getColumnNames,
  getIndexNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';
import { pgliteScope } from './start-pglite';

const plan = (db: Database, query: string, ...params: string[]) =>
  (db.query(`EXPLAIN QUERY PLAN ${query}`).all(...params) as { detail: string }[])
    .map((row) => row.detail)
    .join('; ');

const BY_ACTION =
  'SELECT id FROM audit_events WHERE action = ? ORDER BY occurred_at DESC, id DESC LIMIT 51';
const BY_ACTOR =
  'SELECT id FROM audit_events WHERE actor_user_id = ? ORDER BY occurred_at DESC, id DESC LIMIT 51';

const ARCHIVE_COLUMNS = ['archived_at', 'sold_at', 'sale_price', 'archive_note'];

describe('Migration 0048: v0.2.0 milestone', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 47);
  });

  afterEach(() => {
    db.close();
  });

  test('a share lookup by car and status uses an index instead of scanning', () => {
    const query = 'SELECT shared_with_id FROM vehicle_shares WHERE vehicle_id = ? AND status = ?';
    expect(plan(db, query, 'car', 'accepted')).toContain('SCAN vehicle_shares');
    applyMigration(db, migrations[48]);
    expect(getIndexNames(db, 'vehicle_shares')).toContain('vehicle_shares_vehicle_status_idx');
    expect(plan(db, query, 'car', 'accepted')).toContain(
      'USING INDEX vehicle_shares_vehicle_status_idx'
    );
  });

  test('share notifications for a car are found through an index', () => {
    applyMigration(db, migrations[48]);
    expect(getIndexNames(db, 'share_notifications')).toContain('share_notifications_vehicle_idx');
    expect(plan(db, 'SELECT id FROM share_notifications WHERE vehicle_id = ?', 'car')).toContain(
      'USING INDEX share_notifications_vehicle_idx'
    );
  });

  test('an audit filter by action reads its rows in order from an index', () => {
    expect(plan(db, BY_ACTION, 'x')).not.toContain('audit_events_action_idx');
    applyMigration(db, migrations[48]);
    expect(getIndexNames(db, 'audit_events')).toContain('audit_events_action_idx');
    expect(plan(db, BY_ACTION, 'x')).toMatch(/USING (COVERING )?INDEX audit_events_action_idx/);
    expect(plan(db, BY_ACTION, 'x')).not.toContain('TEMP B-TREE');
  });

  test('an audit filter by who acted reads its rows in order from an index', () => {
    applyMigration(db, migrations[48]);
    expect(getIndexNames(db, 'audit_events')).toContain('audit_events_actor_idx');
    expect(plan(db, BY_ACTOR, 'x')).toMatch(/USING (COVERING )?INDEX audit_events_actor_idx/);
    expect(plan(db, BY_ACTOR, 'x')).not.toContain('TEMP B-TREE');
  });

  test('adds the server feature settings and private network list, empty for an existing server', () => {
    db.run("INSERT OR REPLACE INTO server_settings (id, signup_mode) VALUES (1, 'invite')");
    applyMigration(db, migrations[48]);
    const columns = getColumnNames(db, 'server_settings');
    expect(columns).toContain('community_stats_mode');
    expect(columns).toContain('demo_garage');
    expect(columns).toContain('private_network_allowlist');
    expect(
      db
        .query(
          'SELECT signup_mode, community_stats_mode, demo_garage, private_network_allowlist FROM server_settings'
        )
        .get()
    ).toEqual({
      signup_mode: 'invite',
      community_stats_mode: null,
      demo_garage: null,
      private_network_allowlist: null,
    });
  });

  test('adds the archive columns, empty for existing cars', () => {
    seedCoreData(db);
    const before = countRows(db, 'vehicles');
    applyMigration(db, migrations[48]);
    expect(getColumnNames(db, 'vehicles')).toEqual(expect.arrayContaining(ARCHIVE_COLUMNS));
    expect(countRows(db, 'vehicles')).toBe(before);
    expect(
      db.query('SELECT count(*) AS n FROM vehicles WHERE archived_at IS NOT NULL').get()
    ).toEqual({ n: 0 });
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0020: v0.2.0 milestone', () => {
  const pglites = pgliteScope();
  let db: PGlite;

  beforeEach(async () => {
    db = await pglites.fresh();
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    for (const entry of journal.entries.filter((e) => e.idx <= 20)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
  });

  afterEach(() => pglites.closeAll());

  test('creates the share lookup indexes', async () => {
    const rows = await db.query<{ name: string }>(
      "SELECT indexname AS name FROM pg_indexes WHERE indexname IN ('vehicle_shares_vehicle_status_idx', 'share_notifications_vehicle_idx') ORDER BY indexname"
    );
    expect(rows.rows.map((row) => row.name)).toEqual([
      'share_notifications_vehicle_idx',
      'vehicle_shares_vehicle_status_idx',
    ]);
  });

  test('creates the audit filter indexes and filters read from them in order', async () => {
    const rows = await db.query<{ name: string }>(
      "SELECT indexname AS name FROM pg_indexes WHERE indexname IN ('audit_events_action_idx', 'audit_events_actor_idx') ORDER BY indexname"
    );
    expect(rows.rows.map((row) => row.name)).toEqual([
      'audit_events_action_idx',
      'audit_events_actor_idx',
    ]);

    await db.exec('SET enable_seqscan = off; SET enable_bitmapscan = off');
    for (const [column, index] of [
      ['action', 'audit_events_action_idx'],
      ['actor_user_id', 'audit_events_actor_idx'],
    ]) {
      const result = await db.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT * FROM audit_events WHERE ${column} = 'x' ORDER BY occurred_at DESC, id DESC LIMIT 51`
      );
      const text = result.rows.map((row) => row['QUERY PLAN']).join('\n');
      expect(text).toContain(index);
      expect(text).not.toContain('Sort');
    }
  });

  test('adds the server feature settings as nullable columns', async () => {
    const rows = await db.query<{ column_name: string; is_nullable: string; data_type: string }>(
      "SELECT column_name, is_nullable, data_type FROM information_schema.columns WHERE table_name = 'server_settings' AND column_name IN ('community_stats_mode', 'demo_garage') ORDER BY column_name"
    );
    expect(rows.rows).toEqual([
      { column_name: 'community_stats_mode', is_nullable: 'YES', data_type: 'text' },
      { column_name: 'demo_garage', is_nullable: 'YES', data_type: 'boolean' },
    ]);
  });

  test('adds the private network list as a nullable text column', async () => {
    const rows = await db.query<{ column_name: string; is_nullable: string; data_type: string }>(
      "SELECT column_name, is_nullable, data_type FROM information_schema.columns WHERE table_name = 'server_settings' AND column_name = 'private_network_allowlist'"
    );
    expect(rows.rows).toEqual([
      { column_name: 'private_network_allowlist', is_nullable: 'YES', data_type: 'text' },
    ]);
  });

  test('adds four nullable archive columns', async () => {
    const rows = await db.query<{ column_name: string; is_nullable: string }>(
      "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'vehicles' AND column_name IN ('archived_at', 'sold_at', 'sale_price', 'archive_note') ORDER BY column_name"
    );
    expect(rows.rows).toEqual(
      [...ARCHIVE_COLUMNS].sort().map((column_name) => ({ column_name, is_nullable: 'YES' }))
    );
  });
});
