import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATIONS_DIR = join(import.meta.dir, '../../../drizzle');

export interface MigrationFile {
  idx: number;
  tag: string;
  path: string;
  sql: string;
}

export interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

export interface SnapshotFile {
  idx: number;
  file: string;
  id: string;
  prevId: string;
}

export interface SnapshotTable {
  name: string;
  columns: Record<string, { name: string; type: string; notNull?: boolean; primaryKey?: boolean }>;
  indexes?: Record<string, unknown>;
}

export interface SnapshotContent extends SnapshotFile {
  tables: Record<string, SnapshotTable>;
}

const META_DIR = join(MIGRATIONS_DIR, 'meta');

// drizzle-kit sorts snapshot names and diffs against the last one, so this order is load-bearing.
function snapshotFileNames(): string[] {
  return readdirSync(META_DIR)
    .filter((f) => !f.startsWith('_') && f.endsWith('.json'))
    .sort();
}

function snapshotIdx(file: string): number {
  const match = file.match(/^(\d+)_/);
  return match ? Number.parseInt(match[1], 10) : -1;
}

export function loadJournal(): { version: string; dialect: string; entries: JournalEntry[] } {
  return JSON.parse(readFileSync(join(META_DIR, '_journal.json'), 'utf-8'));
}

export function loadSnapshots(): SnapshotFile[] {
  return snapshotFileNames().map((file) => {
    const raw = JSON.parse(readFileSync(join(META_DIR, file), 'utf-8')) as {
      id: string;
      prevId: string;
    };
    return { idx: snapshotIdx(file), file, id: raw.id, prevId: raw.prevId };
  });
}

export function loadHeadSnapshot(): SnapshotContent {
  const names = snapshotFileNames();
  const file = names[names.length - 1];
  if (!file) {
    throw new Error(`No snapshot files in ${META_DIR}`);
  }
  const raw = JSON.parse(readFileSync(join(META_DIR, file), 'utf-8')) as {
    id: string;
    prevId: string;
    tables: Record<string, SnapshotTable>;
  };
  return { idx: snapshotIdx(file), file, id: raw.id, prevId: raw.prevId, tables: raw.tables };
}

let migrationFiles: MigrationFile[] | null = null;

export function loadMigrations(): MigrationFile[] {
  migrationFiles ??= readMigrationFiles();
  return migrationFiles.map((migration) => ({ ...migration }));
}

function readMigrationFiles(): MigrationFile[] {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
  return files
    .map((f) => {
      const match = f.match(/^(\d+)_/);
      return {
        idx: match ? Number.parseInt(match[1], 10) : 0,
        tag: f.replace('.sql', ''),
        path: join(MIGRATIONS_DIR, f),
        sql: readFileSync(join(MIGRATIONS_DIR, f), 'utf-8'),
      };
    })
    .sort((a, b) => a.idx - b.idx);
}

export function splitStatements(migration: MigrationFile): string[] {
  return migration.sql
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);
}

const DDL_STATEMENT =
  /^(CREATE|ALTER|DROP)\s+(UNIQUE\s+|VIRTUAL\s+|TEMP(ORARY)?\s+)*(TABLE|INDEX|VIEW|TRIGGER)\b/i;

export function migrationChangesSchema(migration: MigrationFile): boolean {
  return splitStatements(migration).some((statement) =>
    DDL_STATEMENT.test(statement.replace(/^(--[^\n]*\n|\s)+/, ''))
  );
}

export function applyMigration(db: Database, migration: MigrationFile): void {
  const statements = splitStatements(migration);

  db.run('BEGIN');
  try {
    for (const stmt of statements) {
      db.run(stmt);
    }
    db.run('COMMIT');
  } catch (error) {
    db.run('ROLLBACK');
    throw new Error(
      `Migration ${migration.tag} failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export function applyMigrationsUpTo(
  db: Database,
  migrations: MigrationFile[],
  upToIndex: number
): void {
  const chosen = migrations.slice(0, upToIndex + 1);
  const template = isBlank(db) && chosen.length === upToIndex + 1 ? templateFor(db, chosen) : null;
  if (template && copyTemplate(template, db)) return;
  for (let i = 0; i <= upToIndex; i++) {
    applyMigration(db, migrations[i]);
  }
}

interface Template {
  schema: string[];
  rows: string[];
  triggers: string[];
}

interface SchemaEntry {
  type: string;
  name: string;
  sql: string | null;
}

let templates = new Map<string, Template>();
let templateSecond = -1;

function clockSecond(db: Database): number {
  return (db.prepare("SELECT CAST(strftime('%s', 'now') AS INTEGER) AS s").get() as { s: number })
    .s;
}

function isBlank(db: Database): boolean {
  return !db.inTransaction && !db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
}

function foreignKeysOn(db: Database): boolean {
  return (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys === 1;
}

function templateFor(db: Database, migrations: MigrationFile[]): Template | null {
  const second = clockSecond(db);
  if (second !== templateSecond) {
    templates = new Map();
    templateSecond = second;
  }
  const foreignKeys = foreignKeysOn(db);
  const key = `${foreignKeys}:${Bun.hash(migrations.map((m) => `${m.tag}\0${m.sql}`).join('\0'))}`;
  const cached = templates.get(key);
  if (cached) return cached;
  const built = buildTemplate(migrations, foreignKeys);
  if (built && clockSecond(db) === second) templates.set(key, built);
  return built;
}

function buildTemplate(migrations: MigrationFile[], foreignKeys: boolean): Template | null {
  const source = new Database(':memory:');
  try {
    source.run(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
    for (const migration of migrations) applyMigration(source, migration);
    return copyable(source) ? snapshot(source) : null;
  } catch {
    return null;
  } finally {
    source.close();
  }
}

function copyable(source: Database): boolean {
  const unsupported = source
    .prepare(
      `SELECT 1 FROM sqlite_temp_master
       UNION ALL SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'
       UNION ALL SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND wr = 1
       UNION ALL SELECT 1 FROM pragma_user_version WHERE user_version <> 0
       LIMIT 1`
    )
    .get();
  return !unsupported;
}

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;

function snapshot(source: Database): Template {
  const entries = source
    .prepare('SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid')
    .all() as SchemaEntry[];
  return {
    schema: entries.filter((e) => e.type !== 'trigger').map((e) => e.sql as string),
    rows: entries.filter((e) => e.type === 'table').flatMap((e) => rowInsert(source, e.name)),
    triggers: entries.filter((e) => e.type === 'trigger').map((e) => e.sql as string),
  };
}

function rowInsert(source: Database, table: string): string[] {
  const columns = (
    source.prepare(`PRAGMA table_xinfo(${quoteName(table)})`).all() as {
      name: string;
      hidden: number;
    }[]
  )
    .filter((column) => column.hidden === 0)
    .map((column) => quoteName(column.name));
  const listed = ['rowid', ...columns];
  const literals = listed.map((column) => `quote(${column})`).join(" || ',' || ");
  const values = source
    .prepare(`SELECT '(' || ${literals} || ')' AS v FROM ${quoteName(table)} ORDER BY rowid`)
    .all() as { v: string }[];
  if (values.length === 0) return [];
  const tuples = values.map((row) => row.v).join(', ');
  return [`INSERT INTO ${quoteName(table)} (${listed.join(', ')}) VALUES ${tuples}`];
}

function copyTemplate(template: Template, db: Database): boolean {
  db.run('BEGIN');
  try {
    db.run('PRAGMA defer_foreign_keys = ON');
    for (const statement of [...template.schema, ...template.rows, ...template.triggers]) {
      db.run(statement);
    }
    db.run('COMMIT');
    return true;
  } catch {
    if (db.inTransaction) db.run('ROLLBACK');
    return false;
  }
}

export function getTables(db: Database): string[] {
  const rows = db
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  return rows.map((r) => r.name).sort();
}

export function getColumnNames(db: Database, table: string): string[] {
  const cols = db.query(`PRAGMA table_info('${table}')`).all() as { name: string }[];
  return cols.map((c) => c.name);
}

export function getIndexNames(db: Database, table: string): string[] {
  const indexes = db.query(`PRAGMA index_list('${table}')`).all() as { name: string }[];
  return indexes.map((i) => i.name);
}

export function countRows(db: Database, table: string): number {
  const result = db.query(`SELECT COUNT(*) as count FROM '${table}'`).get() as { count: number };
  return result.count;
}

export function seedCoreData(db: Database): void {
  db.run(
    "INSERT INTO users (id, email, display_name) VALUES ('u1', 'test@example.com', 'Test User')"
  );
  db.run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)"
  );
  db.run(
    "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('e1', 'v1', 'u1', 'fuel', 1700000000, 4550)"
  );
}
