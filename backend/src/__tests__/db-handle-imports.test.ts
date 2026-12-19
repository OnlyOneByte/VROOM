import { expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ratchet } from '../test-helpers/debt-ratchet';

const SRC_ROOT = join(import.meta.dir, '..');

const DIALECT_FILES = new Set([
  'db/async-sqlite.ts',
  'db/async-postgres.ts',
  'db/handle.ts',
  'db/schema.ts',
]);
const DIALECT_DIRS = ['db/sqlite/', 'db/pg/'];

const SQLITE_HANDLE_TYPE =
  /\b(?:AsyncAppDatabase|AsyncHandle|AsyncTransaction|SqliteAppDatabase|SQLiteColumn|SQLiteTable)\b/;

const TOLERATED = [
  'api/analytics/financing.ts',
  'api/analytics/fuel.ts',
  'api/analytics/insights.ts',
  'api/analytics/query-repository.ts',
  'api/analytics/repository.ts',
  'api/analytics/summary.ts',
  'api/analytics/vehicle.ts',
  'api/audit/audit-log.ts',
  'api/auth/lucia.ts',
  'api/community/collector-repository.ts',
  'api/community/repository.ts',
  'api/drivers/backfill.ts',
  'api/drivers/repository.ts',
  'api/drivers/split.ts',
  'api/drivers/stats.ts',
  'api/expenses/repository.ts',
  'api/expenses/split-service.ts',
  'api/expenses/updated-at.ts',
  'api/financing/repository.ts',
  'api/insurance/claims-repository.ts',
  'api/insurance/repository.ts',
  'api/location/repository.ts',
  'api/location/reverse.ts',
  'api/odometer/repository.ts',
  'api/odometer/routes.ts',
  'api/photos/hand-over-restore.ts',
  'api/photos/photo-ref-repository.ts',
  'api/photos/photo-repository.ts',
  'api/photos/receipt-drafts-route.ts',
  'api/providers/domains/storage/registry.ts',
  'api/providers/routes.ts',
  'api/push/repository.ts',
  'api/reminders/recipients.ts',
  'api/reminders/repository.ts',
  'api/reminders/trigger-service.ts',
  'api/roles/routes.ts',
  'api/settings/repository.ts',
  'api/shares/notifications.ts',
  'api/shares/repository.ts',
  'api/shares/routes.ts',
  'api/signup/routes.ts',
  'api/signup/store.ts',
  'api/sync/backup.ts',
  'api/sync/restore-grants.ts',
  'api/sync/restore.ts',
  'api/transfers/accept.ts',
  'api/transfers/repository.ts',
  'api/trips/checkins.ts',
  'api/trips/draft-routes.ts',
  'api/trips/drafts.ts',
  'api/trips/repository.ts',
  'api/trips/retention.ts',
  'api/trips/service.ts',
  'api/vehicles/repository.ts',
  'app-context.ts',
  'scripts/recover-admin.ts',
  'scripts/rotate-provider-keys.ts',
  'utils/repository.ts',
  'utils/vehicle-access.ts',
];

function productionSources(dir: string = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (['__tests__', 'test-helpers', 'node_modules'].includes(entry)) continue;
      out.push(...productionSources(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts') && !entry.includes('.test.')) {
      out.push(full);
    }
  }
  return out;
}

function isDialectFile(rel: string): boolean {
  return DIALECT_FILES.has(rel) || DIALECT_DIRS.some((dir) => rel.startsWith(dir));
}

function namesSqliteHandleType(src: string): boolean {
  return SQLITE_HANDLE_TYPE.test(src);
}

ratchet({
  name: 'Only the database adapters name SQLite handle types',
  tolerated: TOLERATED,
  guidance:
    'Type database handles with AppDb, AppTx or AppHandle from backend/src/db/handle.ts, so the ' +
    'code does not depend on one SQL dialect. See playbook plan byo-database. New offenders:',
  scan: () =>
    productionSources()
      .map((file) => relative(SRC_ROOT, file))
      .filter((rel) => !isDialectFile(rel))
      .filter((rel) => namesSqliteHandleType(readFileSync(join(SRC_ROOT, rel), 'utf-8'))),
  probe: () => {
    expect(namesSqliteHandleType("import type { AsyncHandle } from '../db/async-sqlite';")).toBe(
      true
    );
    expect(namesSqliteHandleType('constructor(private db: AsyncAppDatabase) {}')).toBe(true);
    expect(namesSqliteHandleType('change: (tx: AsyncTransaction) => Promise<T>')).toBe(true);
    expect(namesSqliteHandleType('function f(c: SQLiteColumn) {}')).toBe(true);
    expect(namesSqliteHandleType("import type { AppHandle } from '../db/handle';")).toBe(false);
    expect(namesSqliteHandleType('if (inAsyncTransaction()) return;')).toBe(false);
    expect(isDialectFile('db/async-sqlite.ts')).toBe(true);
    expect(isDialectFile('db/sqlite/schema.ts')).toBe(true);
    expect(isDialectFile('db/connection.ts')).toBe(false);
  },
});
