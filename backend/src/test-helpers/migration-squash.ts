#!/usr/bin/env bun

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

export interface Journal {
  version: string;
  dialect: string;
  entries: JournalEntry[];
}

export interface SquashResult {
  tag: string;
  squashed: string[];
}

export const MIGRATION_DIRS = ['drizzle', 'drizzle-pg'] as const;

const BREAKPOINT = '--> statement-breakpoint';
const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const SNAPSHOT_FILE = /^(\d{4})_snapshot\.json$/;

const pad = (idx: number) => String(idx).padStart(4, '0');
const snapshotPath = (dir: string, idx: number) => join(dir, 'meta', `${pad(idx)}_snapshot.json`);
const journalPath = (dir: string) => join(dir, 'meta', '_journal.json');

export function readJournal(dir: string): Journal {
  return JSON.parse(readFileSync(journalPath(dir), 'utf8'));
}

export function sameEntry(a: JournalEntry | undefined, b: JournalEntry): boolean {
  return (
    a !== undefined &&
    a.idx === b.idx &&
    a.tag === b.tag &&
    a.when === b.when &&
    a.version === b.version &&
    a.breakpoints === b.breakpoints
  );
}

export function devOnlyEntries(shipped: Journal, head: Journal): JournalEntry[] {
  const drifted = shipped.entries.filter((entry, i) => !sameEntry(head.entries[i], entry));
  if (drifted.length > 0) {
    throw new Error(
      `These journal entries differ from main, so main is not a prefix of this branch: ${drifted.map((e) => e.tag).join(', ')}. Merge main in first.`
    );
  }
  return head.entries.slice(shipped.entries.length);
}

export function lastShippedWhen(shipped: Journal): number {
  return Math.max(0, ...shipped.entries.map((e) => e.when));
}

export function entriesProductionWouldSkip(shipped: Journal, head: Journal): JournalEntry[] {
  const floor = lastShippedWhen(shipped);
  return devOnlyEntries(shipped, head).filter((e) => e.when <= floor);
}

function newestSnapshotBefore(dir: string, idx: number): string | undefined {
  const before = readdirSync(join(dir, 'meta'))
    .map((file) => file.match(SNAPSHOT_FILE))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => Number.parseInt(match[1], 10))
    .filter((n) => n < idx)
    .sort((a, b) => a - b);
  const last = before.at(-1);
  return last === undefined ? undefined : snapshotPath(dir, last);
}

function squashSnapshots(dir: string, cycle: JournalEntry[], idx: number): void {
  const snapshots = cycle.map((e) => snapshotPath(dir, e.idx)).filter((p) => existsSync(p));
  const newest = snapshots.at(-1);
  if (!newest) return;
  const snapshot = JSON.parse(readFileSync(newest, 'utf8')) as { prevId: string };
  const parent = newestSnapshotBefore(dir, idx);
  snapshot.prevId = parent
    ? (JSON.parse(readFileSync(parent, 'utf8')) as { id: string }).id
    : NO_PARENT;
  for (const p of snapshots) rmSync(p);
  writeFileSync(snapshotPath(dir, idx), JSON.stringify(snapshot, null, 2));
}

export function squashFolder(dir: string, shipped: Journal, name: string): SquashResult | null {
  const head = readJournal(dir);
  const cycle = devOnlyEntries(shipped, head);
  const first = cycle[0];
  const last = cycle.at(-1);
  if (!first || !last || cycle.length < 2) return null;

  const tag = `${pad(first.idx)}_${name}`;
  const body = cycle
    .map((e) => readFileSync(join(dir, `${e.tag}.sql`), 'utf8').trim())
    .join(`\n${BREAKPOINT}\n`);
  squashSnapshots(dir, cycle, first.idx);
  for (const e of cycle) rmSync(join(dir, `${e.tag}.sql`));
  writeFileSync(join(dir, `${tag}.sql`), `${body}\n`);

  const merged: JournalEntry = {
    idx: first.idx,
    version: last.version,
    when: Math.max(lastShippedWhen(shipped) + 1, ...cycle.map((e) => e.when)),
    tag,
    breakpoints: true,
  };
  writeFileSync(
    journalPath(dir),
    JSON.stringify({ ...head, entries: [...shipped.entries, merged] }, null, 2)
  );
  return { tag, squashed: cycle.map((e) => e.tag) };
}

export function journalAt(ref: string, dir: string): Journal {
  return JSON.parse(
    execFileSync('git', ['show', `${ref}:./${dir}/meta/_journal.json`], { encoding: 'utf8' })
  );
}

function main(argv: string[]): void {
  const name = argv[0] ?? '';
  const refFlag = argv.indexOf('--shipped');
  const ref = refFlag >= 0 ? (argv[refFlag + 1] ?? '') : 'origin/main';
  if (!/^[a-z0-9_]+$/.test(name)) {
    console.error(
      'Usage: bun run db:squash <milestone_name> [--shipped <ref>] (name: a-z, 0-9, _)'
    );
    process.exitCode = 2;
    return;
  }
  for (const dir of MIGRATION_DIRS) {
    const result = squashFolder(dir, journalAt(ref, dir), name);
    if (!result) {
      console.log(`${dir}: fewer than two migrations newer than ${ref}; nothing to squash.`);
      continue;
    }
    console.log(`${dir}: ${result.squashed.join(', ')} -> ${result.tag}`);
  }
  console.log(
    'Fold the per-migration tests for the squashed tags into the milestone test, then run the backend suite on both databases.'
  );
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
