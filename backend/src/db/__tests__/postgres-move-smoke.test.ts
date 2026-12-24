import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedSessionId } from '../../api/auth/session-id';
import { CONFIG } from '../../config';
import {
  compareBackups,
  exportBackup,
  MOVE_ORIGIN,
  restoreBackup,
  rowCounts,
  signUpSession,
  sqliteSession,
} from '../../scripts/postgres-move-smoke';
import { seedGarage } from '../../scripts/seed';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../test-helpers/http-client';
import { ZipArchive } from '../../test-helpers/zip-archive';

let ctx: TestApp;
let server: ReturnType<typeof Bun.serve>;
let base: string;
let session: string;

beforeEach(async () => {
  if (!CONFIG.cors.origins.includes(MOVE_ORIGIN)) CONFIG.cors.origins.push(MOVE_ORIGIN);
  ctx = await createTestApp();
  await seedGarage(ctx.user.id);
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: ctx.app.fetch });
  base = `http://127.0.0.1:${server.port}`;
  session = ctx.cookie.split('=')[1] ?? '';
}, SETUP_TIMEOUT_MS);

afterEach(async () => {
  await server.stop(true);
  ctx.close();
});

async function withPrivateDir(use: (dir: string) => unknown): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'move-smoke-'));
  try {
    await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the SQLite to Postgres move script', () => {
  test('a backup restored with Replace All keeps every table row count', async () => {
    await withPrivateDir(async (dir) => {
      const before = join(dir, 'move-before.zip');
      const after = join(dir, 'move-after.zip');
      await exportBackup(base, session, before);
      await restoreBackup(base, session, before);
      await exportBackup(base, session, after);
      expect(compareBackups(before, after)).toEqual([]);
    });
  }, 60_000);

  test('the account to move into comes from the sign-up path with a working session', async () => {
    await withPrivateDir(async (dir) => {
      const empty = join(dir, 'move-signup.zip');
      const moved = await signUpSession();
      const me = await fetch(`${base}/api/v1/auth/me`, {
        headers: { Cookie: `auth_session=${moved}`, Origin: MOVE_ORIGIN },
      });
      expect(me.status).toBe(200);
      const body = (await me.json()) as {
        data: { user: { id: string; email: string }; pendingApproval: boolean };
      };
      expect(body.data.user.id).not.toBe(ctx.user.id);
      expect(body.data.user.email).toMatch(/^move-\w+@vroom\.test$/);
      expect(body.data.pendingApproval).toBe(false);
      await exportBackup(base, moved, empty);
      expect(rowCounts(empty)['vehicles.csv'] ?? 0).toBe(0);
    });
  }, 60_000);

  test('a backup with rows missing after the move is reported table by table', async () => {
    await withPrivateDir(async (dir) => {
      const before = join(dir, 'move-full.zip');
      const after = join(dir, 'move-empty.zip');
      await exportBackup(base, session, before);
      const zip = new ZipArchive(before);
      const entry = zip.getEntry('expenses.csv');
      const header = entry?.getData().toString('utf-8').split('\n')[0] ?? '';
      zip.updateFile('expenses.csv', Buffer.from(`${header}\n`, 'utf-8'));
      zip.writeZip(after);
      const differences = compareBackups(before, after);
      expect(differences).toHaveLength(1);
      expect(differences[0]).toMatch(/^expenses\.csv: \d+ on SQLite, 0 on Postgres$/);
    });
  }, 60_000);
});

describe('the SQLite session the move starts from', () => {
  test('signs in as the oldest account, storing the session id hashed, and needs an account', async () => {
    await withPrivateDir((dir) => {
      const path = join(dir, 'move-session.db');
      const file = new Database(path);
      try {
        file.run('CREATE TABLE users (id TEXT PRIMARY KEY, created_at INTEGER)');
        file.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, expires_at INTEGER)');
        expect(() => sqliteSession(path)).toThrow(
          `No account in ${path}; run bun run db:seed first`
        );
        file.run("INSERT INTO users VALUES ('newer', 2), ('oldest', 1)");
        const session = sqliteSession(path);
        expect(file.query('SELECT id, user_id FROM sessions').all()).toEqual([
          { id: storedSessionId(session), user_id: 'oldest' },
        ]);
      } finally {
        file.close();
      }
    });
  });
});

describe('the move script command line', () => {
  test('a session command prints only the session id on stdout, even with info logging', async () => {
    await withPrivateDir((dir) => {
      const { TEST_DB: _testDb, ...env } = process.env;
      const run = Bun.spawnSync(['bun', 'src/scripts/postgres-move-smoke.ts', 'session-postgres'], {
        cwd: join(import.meta.dir, '..', '..', '..'),
        env: { ...env, DATABASE_URL: join(dir, 'move-cli.db'), LOG_LEVEL: 'info' },
      });
      expect(run.exitCode).toBe(0);
      expect(run.stdout.toString()).toMatch(/^[a-z0-9]+\n$/);
      expect(run.stderr.toString()).toContain('Running database migrations');
    });
  }, 60_000);
});

describe('the private directory each test writes into', () => {
  test('is fresh, and removed afterwards even when the test throws', async () => {
    let seen = '';
    await expect(
      withPrivateDir((dir) => {
        seen = dir;
        expect(readdirSync(dir)).toEqual([]);
        writeFileSync(join(dir, 'move-session.db'), '');
        throw new Error('fixture failed');
      })
    ).rejects.toThrow('fixture failed');
    expect(seen.startsWith(join(tmpdir(), 'move-smoke-'))).toBe(true);
    expect(existsSync(seen)).toBe(false);
  });

  test('is never shared by two callers that overlap', async () => {
    const seen: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withPrivateDir(async (dir) => {
      seen.push(dir);
      writeFileSync(join(dir, 'move-session.db'), '');
      await held;
    });
    try {
      await withPrivateDir((dir) => {
        seen.push(dir);
        expect(readdirSync(dir)).toEqual([]);
      });
      expect(existsSync(seen[0] ?? '')).toBe(true);
    } finally {
      release();
      await first;
    }
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
    expect(seen.filter((dir) => existsSync(dir))).toEqual([]);
  });
});
