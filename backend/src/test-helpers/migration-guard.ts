#!/usr/bin/env bun

import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import {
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
import { devOnlyEntries, MIGRATION_DIRS, readJournal } from './migration-squash';

const PG_CATALOG = [
  "SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '-') AS x FROM information_schema.columns WHERE table_schema = 'public'",
  "SELECT indexdef AS x FROM pg_indexes WHERE schemaname = 'public'",
  "SELECT conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) AS x FROM pg_constraint WHERE connamespace = 'public'::regnamespace",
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
    devOnlyEntries(readJournal(shippedDir), readJournal(headDir));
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
  const problems = MIGRATION_DIRS.flatMap((dir) =>
    shippedDrift(join(shippedRoot, dir), dir).map((p) => `${dir}: ${p}`)
  );
  if (!baseRef) return problems;
  const baseRoot = join(scratch, 'base');
  materialize(baseRef, baseRoot);
  const removed = MIGRATION_DIRS.flatMap((dir) =>
    removedMigrations(join(baseRoot, dir), dir).map((file) => `${dir}/${file}`)
  );
  if (removed.length === 0) return problems;
  console.log(`Migrations removed (a squash): ${removed.join(', ')}. Comparing schemas.`);
  return [...problems, ...(await squashSchemaDrift(baseRoot, '.'))];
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
