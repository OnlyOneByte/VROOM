#!/usr/bin/env bun

import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as sqliteDrizzle } from 'drizzle-orm/bun-sqlite';
import { migrate as sqliteMigrate } from 'drizzle-orm/bun-sqlite/migrator';
import { drizzle as pgDrizzle } from 'drizzle-orm/pglite';
import { migrate as pgMigrate } from 'drizzle-orm/pglite/migrator';
import {
  entriesProductionWouldSkip,
  type JournalEntry,
  MIGRATION_DIRS,
  readJournal,
} from './migration-squash';

const PG_CATALOG = [
  "SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '-') AS x FROM information_schema.columns WHERE table_schema = 'public'",
  "SELECT indexdef AS x FROM pg_indexes WHERE schemaname = 'public'",
  "SELECT conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) AS x FROM pg_constraint WHERE connamespace = 'public'::regnamespace",
  "SELECT tgrelid::regclass::text || ' ' || pg_get_triggerdef(oid) AS x FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text NOT LIKE 'drizzle.%'",
  "SELECT 'function ' || pg_get_functiondef(oid) AS x FROM pg_proc WHERE pronamespace = 'public'::regnamespace",
  "SELECT 'view ' || viewname || ' ' || definition AS x FROM pg_views WHERE schemaname = 'public'",
];

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

export function shippedDrift(shippedDir: string, headDir: string): string[] {
  const problems: string[] = [];
  try {
    const skipped = entriesProductionWouldSkip(readJournal(shippedDir), readJournal(headDir));
    for (const entry of skipped) {
      problems.push(
        `${entry.tag} has a journal \`when\` no newer than main's last migration, so production would never apply it; give it a newer \`when\``
      );
    }
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  for (const file of filesUnder(shippedDir)) {
    if (file === join('meta', '_journal.json')) continue;
    const head = join(headDir, file);
    if (!existsSync(head)) problems.push(`${file} is on main but missing here`);
    else if (!readFileSync(head).equals(readFileSync(join(shippedDir, file)))) {
      problems.push(`${file} is on main and was changed`);
    }
  }
  return problems;
}

export function newlyShipped(shippedDir: string, baseDir: string): string[] {
  const inBase = new Set(readJournal(baseDir).entries.map((e) => e.tag));
  return readJournal(shippedDir)
    .entries.map((e) => e.tag)
    .filter((tag) => !inBase.has(tag));
}

interface DevMigration {
  entry: JournalEntry;
  sql: string;
}

function migrationSql(dir: string, tag: string): string {
  return readFileSync(join(dir, `${tag}.sql`), 'utf8').trim();
}

export function devOnlyMigrations(shippedDir: string, dir: string): DevMigration[] {
  const shipped = new Set(
    readJournal(shippedDir).entries.map((e) => migrationSql(shippedDir, e.tag))
  );
  return readJournal(dir)
    .entries.map((entry) => ({ entry, sql: migrationSql(dir, entry.tag) }))
    .filter((m) => !shipped.has(m.sql));
}

export function lostDevMigrations(shippedDir: string, baseDir: string, headDir: string): string[] {
  const kept = new Set(devOnlyMigrations(shippedDir, headDir).map((m) => m.sql));
  return devOnlyMigrations(shippedDir, baseDir)
    .filter((m) => !kept.has(m.sql))
    .map((m) => `${m.entry.tag} is a dev migration that this merge dropped or changed`);
}

export function mergeBackExpected(shippedDir: string, baseDir: string, outDir: string): void {
  cpSync(shippedDir, outDir, { recursive: true });
  const journal = readJournal(shippedDir);
  let last = journal.entries.at(-1);
  for (const { entry, sql } of devOnlyMigrations(shippedDir, baseDir)) {
    const tag = `dev_${entry.tag}`;
    writeFileSync(join(outDir, `${tag}.sql`), sql);
    last = { ...entry, tag, idx: (last?.idx ?? -1) + 1, when: (last?.when ?? 0) + 1 };
    journal.entries.push(last);
  }
  writeFileSync(join(outDir, 'meta', '_journal.json'), JSON.stringify(journal, null, 2));
}

export function removedMigrations(baseDir: string, headDir: string): string[] {
  return filesUnder(baseDir).filter(
    (file) => file.endsWith('.sql') && !existsSync(join(headDir, file))
  );
}

export function sqliteCatalog(dir: string): string[] {
  const db = new Database(':memory:');
  try {
    sqliteMigrate(sqliteDrizzle(db), { migrationsFolder: dir });
    const rows = db
      .query<{ x: string }, []>(
        "SELECT type || ' ' || name || ' ' || tbl_name || ' ' || coalesce(sql, '-') AS x FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'"
      )
      .all();
    return rows.map((row) => row.x).sort();
  } finally {
    db.close();
  }
}

export async function pgCatalog(dir: string): Promise<string[]> {
  const client = new PGlite();
  try {
    await pgMigrate(pgDrizzle(client), { migrationsFolder: dir });
    const results = await Promise.all(PG_CATALOG.map((q) => client.query<{ x: string }>(q)));
    return results.flatMap((r) => r.rows.map((row) => row.x)).sort();
  } finally {
    await client.close();
  }
}

export function catalogDiff(label: string, before: string[], after: string[]): string[] {
  const gone = before
    .filter((line) => !after.includes(line))
    .map((line) => `${label} lost: ${line}`);
  const added = after
    .filter((line) => !before.includes(line))
    .map((line) => `${label} gained: ${line}`);
  return [...gone, ...added];
}

export async function squashSchemaDrift(baseRoot: string, headRoot: string): Promise<string[]> {
  return [
    ...catalogDiff(
      'SQLite',
      sqliteCatalog(join(baseRoot, 'drizzle')),
      sqliteCatalog(join(headRoot, 'drizzle'))
    ),
    ...catalogDiff(
      'Postgres',
      await pgCatalog(join(baseRoot, 'drizzle-pg')),
      await pgCatalog(join(headRoot, 'drizzle-pg'))
    ),
  ];
}

export async function mergeBackDrift(
  shippedRoot: string,
  baseRoot: string,
  headRoot: string,
  scratch: string
): Promise<string[]> {
  const expectedRoot = join(scratch, 'merge-back-expected');
  const lost = MIGRATION_DIRS.flatMap((dir) =>
    lostDevMigrations(join(shippedRoot, dir), join(baseRoot, dir), join(headRoot, dir)).map(
      (p) => `${dir}: ${p}`
    )
  );
  for (const dir of MIGRATION_DIRS) {
    mergeBackExpected(join(shippedRoot, dir), join(baseRoot, dir), join(expectedRoot, dir));
  }
  console.log("Merging main's migrations in: comparing with main's schema plus dev's own.");
  try {
    return [...lost, ...(await squashSchemaDrift(expectedRoot, headRoot))];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [...lost, `main's migrations followed by dev's own do not apply cleanly: ${reason}`];
  }
}

export async function checkRoots(
  shippedRoot: string,
  baseRoot: string | undefined,
  headRoot: string,
  scratch: string
): Promise<string[]> {
  const problems = MIGRATION_DIRS.flatMap((dir) =>
    shippedDrift(join(shippedRoot, dir), join(headRoot, dir)).map((p) => `${dir}: ${p}`)
  );
  if (!baseRoot) return problems;
  const merged = MIGRATION_DIRS.flatMap((dir) =>
    newlyShipped(join(shippedRoot, dir), join(baseRoot, dir))
  );
  if (merged.length > 0) {
    return [...problems, ...(await mergeBackDrift(shippedRoot, baseRoot, headRoot, scratch))];
  }
  const removed = MIGRATION_DIRS.flatMap((dir) =>
    removedMigrations(join(baseRoot, dir), join(headRoot, dir)).map((file) => `${dir}/${file}`)
  );
  if (removed.length === 0) return problems;
  console.log(`Migrations removed (a squash): ${removed.join(', ')}. Comparing schemas.`);
  return [...problems, ...(await squashSchemaDrift(baseRoot, headRoot))];
}

export function materialize(ref: string, into: string): void {
  for (const dir of MIGRATION_DIRS) {
    const files = execFileSync('git', ['ls-tree', '-r', '--name-only', ref, '--', dir], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean);
    for (const file of files) {
      const target = join(into, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, execFileSync('git', ['show', `${ref}:./${file}`]));
    }
  }
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function check(shippedRef: string, baseRef: string | undefined, scratch: string) {
  const shippedRoot = join(scratch, 'shipped');
  materialize(shippedRef, shippedRoot);
  if (!baseRef) return checkRoots(shippedRoot, undefined, '.', scratch);
  const baseRoot = join(scratch, 'base');
  materialize(baseRef, baseRoot);
  return checkRoots(shippedRoot, baseRoot, '.', scratch);
}

async function main(argv: string[]): Promise<void> {
  const shippedRef = flag(argv, '--shipped') ?? 'origin/main';
  const scratch = mkdtempSync(join(tmpdir(), 'migration-guard-'));
  try {
    const problems = await check(shippedRef, flag(argv, '--base'), scratch);
    if (problems.length > 0) {
      console.error(
        `Migrations already on main (${shippedRef}) must never change, and a squash must keep the schema identical. See docs/conventions/DatabaseMigrations.md.\n${problems.join('\n')}`
      );
      process.exitCode = 1;
      return;
    }
    console.log('Shipped migrations are unchanged.');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
