import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openMigratedDatabase } from './migration-helpers';
import { pgliteScope } from './start-pglite';

const FK_INDEX_ALLOWLIST: Record<string, string> = {
  'community_collector.added_by': 'single-row server table',
  'driver_backfills.created_by': 'short-lived undo batches, a few per car',
  'permission_overrides.set_by': 'provenance only, a few overrides per member',
  'role_assignments.granted_by': 'provenance only, a few assignments per member',
  'server_invites.created_by': 'small server table of admin invites',
  'server_invites.used_by': 'small server table of admin invites',
  'server_settings.ai_llm_provider_id': 'single-row server table',
  'server_settings.ai_vision_provider_id': 'single-row server table',
  'server_settings.community_collector_url_by': 'single-row server table',
  'server_settings.updated_by': 'single-row server table',
  'share_notifications.person_id': 'only scanned on account delete, reads go through user_id',
  'trip_drafts.user_id': 'at most one short-lived draft per car',
  'vehicle_drivers.created_by': 'provenance only, a few drivers per car',
  'vehicle_shares.financials_shown_by': 'provenance only, a few shares per car',
};

interface ForeignKeyLead {
  column: string;
  led: boolean;
}

interface Engine {
  exec(statement: string): Promise<void>;
  foreignKeys(): Promise<ForeignKeyLead[]>;
}

function unlistedGaps(foreignKeys: ForeignKeyLead[]): string[] {
  return foreignKeys
    .filter((fk) => !fk.led && !(fk.column in FK_INDEX_ALLOWLIST))
    .map((fk) => fk.column)
    .sort();
}

function staleEntries(foreignKeys: ForeignKeyLead[]): string[] {
  const gaps = new Set(foreignKeys.filter((fk) => !fk.led).map((fk) => fk.column));
  return Object.keys(FK_INDEX_ALLOWLIST)
    .filter((column) => !gaps.has(column))
    .sort();
}

function sqliteLeadingColumns(db: Database, table: string): Set<string> {
  const indexes = db.query(`PRAGMA index_list('${table}')`).all() as {
    name: string;
    partial: number;
  }[];
  const indexLeads = indexes
    .filter((index) => index.partial === 0)
    .map((index) => {
      const keys = db.query(`PRAGMA index_info('${index.name}')`).all() as {
        seqno: number;
        name: string | null;
      }[];
      return keys.find((key) => key.seqno === 0)?.name;
    });
  const columns = db.query(`PRAGMA table_info('${table}')`).all() as { name: string; pk: number }[];
  const primaryLead = columns.find((column) => column.pk === 1)?.name;
  return new Set([...indexLeads, primaryLead].filter((name): name is string => Boolean(name)));
}

function sqliteForeignKeys(db: Database): ForeignKeyLead[] {
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
    .all() as { name: string }[];
  return tables.flatMap(({ name }) => {
    const leads = sqliteLeadingColumns(db, name);
    const foreignKeys = db.query(`PRAGMA foreign_key_list('${name}')`).all() as {
      seq: number;
      from: string;
    }[];
    return foreignKeys
      .filter((fk) => fk.seq === 0)
      .map((fk) => ({ column: `${name}.${fk.from}`, led: leads.has(fk.from) }));
  });
}

const PG_FOREIGN_KEYS = `SELECT t.relname || '.' || a.attname AS fk_column,
    EXISTS (
      SELECT 1 FROM pg_index i
      WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1] AND i.indpred IS NULL
    ) AS led
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
  WHERE c.contype = 'f' AND n.nspname = 'public'
  ORDER BY fk_column`;

function sqliteEngine(db: Database): Engine {
  return {
    exec: async (statement) => {
      db.run(statement);
    },
    foreignKeys: async () => sqliteForeignKeys(db),
  };
}

function describeEngine(name: string, open: () => Promise<{ engine: Engine; close(): unknown }>) {
  describe(`foreign key indexes on the migrated ${name} schema`, () => {
    let engine: Engine;
    let close: () => unknown;

    beforeEach(async () => {
      const opened = await open();
      engine = opened.engine;
      close = () => opened.close();
    });

    afterEach(() => close());

    test('every foreign key child column leads a non-partial index or the primary key', async () => {
      expect(unlistedGaps(await engine.foreignKeys())).toEqual([]);
    });

    test('every allowlisted column is still an unindexed foreign key, so the list only shrinks', async () => {
      expect(staleEntries(await engine.foreignKeys())).toEqual([]);
    });

    test('an allowlisted column that gains a plain index is reported as stale', async () => {
      await engine.exec(
        'CREATE INDEX probe_partial_idx ON trip_drafts (user_id) WHERE user_id IS NOT NULL'
      );
      expect(staleEntries(await engine.foreignKeys())).toEqual([]);
      await engine.exec('CREATE INDEX probe_stale_idx ON trip_drafts (user_id)');
      expect(staleEntries(await engine.foreignKeys())).toEqual(['trip_drafts.user_id']);
    });

    test('a table whose name only resembles the reserved sqlite_ prefix is checked', async () => {
      await engine.exec('CREATE TABLE sqlite3_imports (user_id text REFERENCES users (id))');
      expect(unlistedGaps(await engine.foreignKeys())).toEqual(['sqlite3_imports.user_id']);
    });

    test('a column whose plain index is dropped is reported', async () => {
      await engine.exec('DROP INDEX trips_driver_idx');
      expect(unlistedGaps(await engine.foreignKeys())).toEqual(['trips.driver_id']);
    });

    test('a partial index or an index the column does not lead leaves it reported', async () => {
      await engine.exec('DROP INDEX trips_driver_idx');
      await engine.exec(
        'CREATE INDEX probe_partial_idx ON trips (driver_id) WHERE driver_id IS NOT NULL'
      );
      await engine.exec('CREATE INDEX probe_second_idx ON trips (vehicle_id, driver_id)');
      expect(unlistedGaps(await engine.foreignKeys())).toEqual(['trips.driver_id']);
    });

    test('a primary key led by the column counts as its index', async () => {
      const usage = (await engine.foreignKeys()).find(
        (fk) => fk.column === 'server_ai_usage.user_id'
      );
      expect(usage).toEqual({ column: 'server_ai_usage.user_id', led: true });
    });

    test('a multi-column foreign key is judged by its first column', async () => {
      await engine.exec(
        'CREATE TABLE probe_usage (lead_id text, month text, FOREIGN KEY (lead_id, month) REFERENCES server_ai_usage (user_id, month))'
      );
      await engine.exec('CREATE INDEX probe_usage_month_idx ON probe_usage (month)');
      expect(unlistedGaps(await engine.foreignKeys())).toEqual(['probe_usage.lead_id']);
      await engine.exec('CREATE INDEX probe_usage_lead_idx ON probe_usage (lead_id)');
      expect(unlistedGaps(await engine.foreignKeys())).toEqual([]);
    });
  });
}

describeEngine('SQLite', async () => {
  const db = openMigratedDatabase();
  return { engine: sqliteEngine(db), close: () => db.close() };
});

const pglites = pgliteScope();

describeEngine('Postgres', async () => {
  const db = await pglites.migrated();
  return {
    engine: {
      exec: async (statement) => {
        await db.exec(statement);
      },
      foreignKeys: async () =>
        (await db.query<{ fk_column: string; led: boolean }>(PG_FOREIGN_KEYS)).rows.map((row) => ({
          column: row.fk_column,
          led: row.led,
        })),
    },
    close: () => pglites.closeAll(),
  };
});
