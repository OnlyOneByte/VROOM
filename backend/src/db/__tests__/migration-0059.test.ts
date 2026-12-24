import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { applyMigration, applyMigrationsUpTo, loadMigrations } from './migration-helpers';
import { pgliteScope } from './start-pglite';

interface Runner {
  run(statement: string): Promise<void>;
  all(statement: string): Promise<Record<string, unknown>[]>;
  bool(value: unknown): boolean;
}

const SEED = [
  "INSERT INTO users (id, email, display_name) VALUES ('u1', 'test@example.com', 'Test User')",
  "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)",
  "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v2', 'u1', 'Honda', 'Fit', 2020)",
  "INSERT INTO insurance_policies (id, user_id, company) VALUES ('p1', 'u1', 'Acme')",
  "INSERT INTO insurance_terms (id, policy_id, start_date, end_date) VALUES ('t1', 'p1', 1700000000, 1715000000)",
  "INSERT INTO insurance_term_vehicles (term_id, vehicle_id, position) VALUES ('t1', 'v1', 1)",
];

const coverage = (id: string, code: string, vehicleId: string | null = null) =>
  `INSERT INTO insurance_coverages (id, term_id, vehicle_id, code) VALUES ('${id}', 't1', ${vehicleId ? `'${vehicleId}'` : 'NULL'}, '${code}')`;

const count = async (db: Runner, table: string) =>
  Number((await db.all(`SELECT count(*) AS n FROM ${table}`))[0]?.n);

function behaviours(open: () => Promise<Runner>, close: () => Promise<void>) {
  let db: Runner;

  beforeEach(async () => {
    db = await open();
  });

  afterEach(close);

  test('existing policies, terms and covered cars keep their data with safe defaults', async () => {
    const [policy] = await db.all(
      "SELECT company, renewal_reminder, policy_number FROM insurance_policies WHERE id = 'p1'"
    );
    expect(policy?.company).toBe('Acme');
    expect(db.bool(policy?.renewal_reminder)).toBe(false);
    expect(policy?.policy_number).toBeNull();
    const [term] = await db.all(
      "SELECT status, refund_total, premium_total, payment_plan FROM insurance_terms WHERE id = 't1'"
    );
    expect(term?.status).toBe('active');
    expect(Number(term?.refund_total)).toBe(0);
    expect(term?.premium_total).toBeNull();
    expect(term?.payment_plan).toBeNull();
    const [covered] = await db.all('SELECT position, premium_amount FROM insurance_term_vehicles');
    expect(Number(covered?.position)).toBe(1);
    expect(covered?.premium_amount).toBeNull();
  });

  test('a term holds each coverage once, plus any number of other coverages', async () => {
    await db.run(coverage('c1', 'collision'));
    await db.run(coverage('c2', 'other'));
    await db.run(coverage('c3', 'other'));
    await expect(db.run(coverage('c4', 'collision'))).rejects.toThrow();
    expect(await count(db, 'insurance_coverages')).toBe(3);
  });

  test('each car on a term holds each coverage once', async () => {
    await db.run(coverage('c1', 'comprehensive'));
    await db.run(coverage('c2', 'comprehensive', 'v1'));
    await db.run(coverage('c3', 'comprehensive', 'v2'));
    await db.run(coverage('c4', 'other', 'v1'));
    await db.run(coverage('c5', 'other', 'v1'));
    await expect(db.run(coverage('c6', 'comprehensive', 'v1'))).rejects.toThrow();
    expect(await count(db, 'insurance_coverages')).toBe(5);
  });

  test('removing a term or a policy removes its coverages, discounts and drivers', async () => {
    await db.run(coverage('c1', 'collision'));
    await db.run(
      "INSERT INTO insurance_term_discounts (id, term_id, label, amount) VALUES ('d1', 't1', 'Multi-car', 5000)"
    );
    await db.run(
      "INSERT INTO insurance_policy_drivers (id, policy_id, name) VALUES ('n1', 'p1', 'Sam')"
    );
    const [driver] = await db.all('SELECT excluded, position FROM insurance_policy_drivers');
    expect(db.bool(driver?.excluded)).toBe(false);
    expect(Number(driver?.position)).toBe(0);

    await db.run("DELETE FROM insurance_terms WHERE id = 't1'");
    expect(await count(db, 'insurance_coverages')).toBe(0);
    expect(await count(db, 'insurance_term_discounts')).toBe(0);
    expect(await count(db, 'insurance_policy_drivers')).toBe(1);

    await db.run("DELETE FROM insurance_policies WHERE id = 'p1'");
    expect(await count(db, 'insurance_policy_drivers')).toBe(0);
  });

  test('removing a car removes its own coverages and keeps the term-wide ones', async () => {
    await db.run(coverage('c1', 'collision'));
    await db.run(coverage('c2', 'collision', 'v2'));
    await db.run("DELETE FROM vehicles WHERE id = 'v2'");
    expect(await db.all('SELECT id FROM insurance_coverages')).toEqual([{ id: 'c1' }]);
  });
}

describe('Migration 0059: structured insurance terms', () => {
  let sqlite: Database;
  const migrations = loadMigrations();

  behaviours(
    async () => {
      sqlite = new Database(':memory:');
      sqlite.run('PRAGMA foreign_keys = ON');
      applyMigrationsUpTo(sqlite, migrations, 58);
      for (const statement of SEED) sqlite.run(statement);
      applyMigration(sqlite, migrations[59]);
      return {
        run: async (statement) => {
          sqlite.run(statement);
        },
        all: async (statement) => sqlite.query(statement).all() as Record<string, unknown>[],
        bool: (value) => value === 1,
      };
    },
    async () => sqlite.close()
  );
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0031: structured insurance terms', () => {
  const pglites = pgliteScope();
  let pg: PGlite;
  const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  const tags = (from: number, to: number) =>
    journal.entries.filter((e) => e.idx >= from && e.idx <= to).map((e) => e.tag);

  behaviours(
    async () => {
      pg = await pglites.fresh();
      for (const tag of tags(0, 30)) {
        for (const statement of pgStatements(tag)) await pg.exec(statement);
      }
      for (const statement of SEED) await pg.exec(statement);
      for (const statement of pgStatements(tags(31, 31)[0] ?? '')) await pg.exec(statement);
      return {
        run: async (statement) => {
          await pg.exec(statement);
        },
        all: async (statement) => (await pg.query<Record<string, unknown>>(statement)).rows,
        bool: (value) => value === true,
      };
    },
    () => pglites.closeAll()
  );
});
