import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkRoots,
  newlyShipped,
  removedMigrations,
  shippedDrift,
  squashSchemaDrift,
} from '../migration-guard';
import {
  devOnlyEntries,
  type Journal,
  MIGRATION_DIRS,
  readJournal,
  squashFolder,
} from '../migration-squash';

const BACKEND = join(import.meta.dir, '../../..');
const CYCLE = 3;

let root: string;
const head = () => join(root, 'head');
const shipped = () => join(root, 'shipped');
const squashed = () => join(root, 'squashed');

function journalPath(base: string, dir: string): string {
  return join(base, dir, 'meta', '_journal.json');
}

function makeShipped(dir: string): Journal {
  const journal = readJournal(join(head(), dir));
  const cycle = journal.entries.slice(-CYCLE);
  const kept = { ...journal, entries: journal.entries.slice(0, -CYCLE) };
  for (const entry of cycle) {
    rmSync(join(shipped(), dir, `${entry.tag}.sql`));
    rmSync(join(shipped(), dir, 'meta', `${String(entry.idx).padStart(4, '0')}_snapshot.json`), {
      force: true,
    });
  }
  writeFileSync(journalPath(shipped(), dir), JSON.stringify(kept, null, 2));
  return kept;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'migration-tooling-'));
  for (const base of [head(), shipped(), squashed()]) {
    for (const dir of MIGRATION_DIRS)
      cpSync(join(BACKEND, dir), join(base, dir), { recursive: true });
  }
  for (const dir of MIGRATION_DIRS)
    squashFolder(join(squashed(), dir), makeShipped(dir), 'milestone');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('squashing a release cycle', () => {
  test('folds the dev-only migrations into one entry and leaves main untouched', () => {
    for (const dir of MIGRATION_DIRS) {
      const before = readJournal(join(head(), dir)).entries;
      const after = readJournal(join(squashed(), dir)).entries;
      const first = before[before.length - CYCLE];
      expect(after).toHaveLength(before.length - CYCLE + 1);
      expect(after.slice(0, -1)).toEqual(before.slice(0, -CYCLE));
      expect(after.at(-1)?.tag).toBe(`${String(first?.idx).padStart(4, '0')}_milestone`);
      expect(after.at(-1)?.when).toBe(before.at(-1)?.when);
      expect(existsSync(join(squashed(), dir, `${after.at(-1)?.tag}.sql`))).toBe(true);
      expect(shippedDrift(join(shipped(), dir), join(squashed(), dir))).toEqual([]);
      expect(removedMigrations(join(head(), dir), join(squashed(), dir))).toHaveLength(CYCLE);
    }
  });

  test('keeps the snapshot chain linked to main', () => {
    for (const dir of MIGRATION_DIRS) {
      const meta = join(squashed(), dir, 'meta');
      const idx = String(readJournal(join(squashed(), dir)).entries.at(-1)?.idx).padStart(4, '0');
      const snapshots = readdirSync(meta)
        .filter((file) => file.endsWith('_snapshot.json'))
        .sort()
        .map((file) => JSON.parse(readFileSync(join(meta, file), 'utf8')));
      const [parent, milestone] = snapshots.slice(-2);
      expect(existsSync(join(meta, `${idx}_snapshot.json`))).toBe(true);
      expect(milestone.prevId).toBe(parent.id);
    }
  });

  test('builds the same schema as the unsquashed history on SQLite and Postgres', async () => {
    expect(await squashSchemaDrift(head(), squashed())).toEqual([]);
  }, 120000);

  test('does nothing for a cycle of fewer than two migrations', () => {
    const dir = join(root, 'single');
    cpSync(join(BACKEND, 'drizzle'), dir, { recursive: true });
    const journal = readJournal(dir);
    expect(
      squashFolder(dir, { ...journal, entries: journal.entries.slice(0, -1) }, 'x')
    ).toBeNull();
  });
});

describe('the migration guard', () => {
  test('flags a migration on main whose SQL was edited', () => {
    const dir = join(root, 'edited');
    cpSync(join(squashed(), 'drizzle'), dir, { recursive: true });
    appendFileSync(join(dir, '0000_baseline.sql'), '\nSELECT 1;');
    expect(shippedDrift(join(shipped(), 'drizzle'), dir)).toEqual([
      '0000_baseline.sql is on main and was changed',
    ]);
  });

  test('flags a journal entry on main whose `when` was edited', () => {
    const journal = readJournal(join(shipped(), 'drizzle'));
    const edited = structuredClone(journal);
    const entry = edited.entries[1];
    if (entry) entry.when += 1;
    expect(() => devOnlyEntries(journal, edited)).toThrow(journal.entries[1]?.tag);
  });

  test('flags a squash that also changes the schema', async () => {
    const base = join(root, 'drifted');
    cpSync(squashed(), base, { recursive: true });
    const tag = readJournal(join(base, 'drizzle')).entries.at(-1)?.tag;
    appendFileSync(
      join(base, 'drizzle', `${tag}.sql`),
      '--> statement-breakpoint\nALTER TABLE users ADD extra text;'
    );
    const drift = await squashSchemaDrift(head(), base);
    expect(drift.some((line) => line.startsWith('SQLite gained: table users'))).toBe(true);
    expect(drift.every((line) => line.startsWith('SQLite'))).toBe(true);
  }, 120000);

  test('flags a squash that drops a Postgres trigger and its function', async () => {
    const base = join(root, 'pg-drifted');
    cpSync(squashed(), base, { recursive: true });
    const tag = readJournal(join(base, 'drizzle-pg')).entries.at(-1)?.tag;
    appendFileSync(
      join(base, 'drizzle-pg', `${tag}.sql`),
      '--> statement-breakpoint\nDROP TRIGGER "audit_events_append_only" ON "audit_events";--> statement-breakpoint\nDROP FUNCTION "audit_events_append_only"();'
    );
    const drift = await squashSchemaDrift(head(), base);
    expect(drift.length).toBeGreaterThan(0);
    expect(drift.every((line) => line.startsWith('Postgres lost'))).toBe(true);
    expect(drift.some((line) => line.includes('TRIGGER audit_events_append_only'))).toBe(true);
    expect(drift.some((line) => line.startsWith('Postgres lost: function'))).toBe(true);
  }, 120000);

  test('flags a migration on main that was deleted', () => {
    const dir = join(root, 'deleted');
    cpSync(join(squashed(), 'drizzle'), dir, { recursive: true });
    rmSync(join(dir, '0001_share_invited_email.sql'));
    expect(shippedDrift(join(shipped(), 'drizzle'), dir)).toEqual([
      '0001_share_invited_email.sql is on main but missing here',
    ]);
  });

  test('flags a migration newer than main whose `when` production would skip', () => {
    const dir = join(root, 'stale-when');
    cpSync(join(squashed(), 'drizzle'), dir, { recursive: true });
    const journal = readJournal(dir);
    const milestone = journal.entries.at(-1);
    const floor = readJournal(join(shipped(), 'drizzle')).entries.at(-1)?.when ?? 0;
    if (milestone) milestone.when = floor;
    writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify(journal, null, 2));
    const problems = shippedDrift(join(shipped(), 'drizzle'), dir);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`${milestone?.tag} has a journal`);
  });

  test('a squash always gets a `when` newer than main, even after a hotfix', () => {
    const dir = join(root, 'after-hotfix');
    cpSync(join(BACKEND, 'drizzle'), dir, { recursive: true });
    const journal = readJournal(dir);
    const shippedJournal = { ...journal, entries: journal.entries.slice(0, -CYCLE) };
    const floor = shippedJournal.entries.at(-1)?.when ?? 0;
    for (const entry of journal.entries.slice(-CYCLE)) entry.when = floor - 10;
    writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify(journal, null, 2));
    squashFolder(dir, shippedJournal, 'milestone');
    expect(readJournal(dir).entries.at(-1)?.when).toBe(floor + 1);
  });

  test('a merge of main into dev names the migrations it brings in', () => {
    expect(newlyShipped(join(head(), 'drizzle'), join(shipped(), 'drizzle'))).toHaveLength(CYCLE);
    expect(newlyShipped(join(shipped(), 'drizzle'), join(head(), 'drizzle'))).toEqual([]);
  });
});

function migrationsWithout(name: string, dropped: (fromEnd: number) => boolean): string {
  const base = join(root, name);
  for (const dir of MIGRATION_DIRS) {
    const target = join(base, dir);
    cpSync(join(BACKEND, dir), target, { recursive: true });
    const journal = readJournal(target);
    const total = journal.entries.length;
    const gone = journal.entries.filter((_, i) => dropped(total - i));
    for (const entry of gone) {
      rmSync(join(target, `${entry.tag}.sql`));
      rmSync(join(target, 'meta', `${String(entry.idx).padStart(4, '0')}_snapshot.json`), {
        force: true,
      });
    }
    const kept = journal.entries.filter((entry) => !gone.includes(entry));
    writeFileSync(
      join(target, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: kept }, null, 2)
    );
  }
  return base;
}

describe('a merge of main into dev', () => {
  let main: string;
  let dev: string;

  beforeAll(() => {
    main = migrationsWithout('mb-main', (fromEnd) => fromEnd === 1);
    dev = migrationsWithout('mb-dev', (fromEnd) => fromEnd === 2 || fromEnd === 3);
  });

  function headCopy(name: string, edit: (dir: string, tag: string) => void): string {
    const target = join(root, name);
    cpSync(head(), target, { recursive: true });
    for (const dir of MIGRATION_DIRS) {
      const tag = readJournal(join(target, dir)).entries.at(-1)?.tag ?? '';
      edit(join(target, dir), tag);
    }
    return target;
  }

  test("passes when dev keeps its own migrations after main's hotfix", async () => {
    expect(await checkRoots(main, dev, head(), join(root, 'mb-ok'))).toEqual([]);
  }, 120000);

  test("passes when the merge renumbers dev's own migration", async () => {
    const renamed = headCopy('mb-renamed', (dir, tag) => {
      const journal = readJournal(dir);
      const last = journal.entries.at(-1);
      if (last) last.tag = `${tag}_renumbered`;
      writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify(journal, null, 2));
      cpSync(join(dir, `${tag}.sql`), join(dir, `${tag}_renumbered.sql`));
      rmSync(join(dir, `${tag}.sql`));
    });
    expect(await checkRoots(main, dev, renamed, join(root, 'mb-renamed-scratch'))).toEqual([]);
  }, 120000);

  test("flags a merge that drops one of dev's own migrations", async () => {
    const devWithTable = join(root, 'mb-dev-table');
    cpSync(dev, devWithTable, { recursive: true });
    for (const dir of MIGRATION_DIRS) {
      const tag = readJournal(join(devWithTable, dir)).entries.at(-1)?.tag ?? '';
      appendFileSync(
        join(devWithTable, dir, `${tag}.sql`),
        '\n--> statement-breakpoint\nCREATE TABLE mb_probe (id text);'
      );
    }
    const problems = await checkRoots(main, devWithTable, main, join(root, 'mb-bad'));
    expect(problems.some((line) => line.includes('dev migration that this merge dropped'))).toBe(
      true
    );
    expect(problems.some((line) => line.startsWith('SQLite lost'))).toBe(true);
    expect(problems.some((line) => line.startsWith('Postgres lost'))).toBe(true);
  }, 120000);

  test("flags a merge that rewrites a dev migration's data statements", async () => {
    const rewritten = headCopy('mb-rewritten', (dir, tag) => {
      appendFileSync(
        join(dir, `${tag}.sql`),
        '\n--> statement-breakpoint\nUPDATE users SET email = email;'
      );
    });
    const problems = await checkRoots(main, dev, rewritten, join(root, 'mb-rewritten-scratch'));
    expect(problems).toHaveLength(2);
    expect(problems.every((line) => line.includes('dropped or changed'))).toBe(true);
  }, 120000);
});
