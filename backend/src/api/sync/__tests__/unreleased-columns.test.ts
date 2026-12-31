import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { getTableColumns, inArray, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { appContext } from '../../../app-context';
import { insertSelect, rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT, dbCapabilities } from '../../../db/dialect/active';
import {
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  releasedColumns,
  UNRELEASED_COLUMNS,
} from '../../../db/schema';
import { FakeGoogleStore, makeFakeSheetsClients } from '../../../test-helpers/fake-google-clients';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { seedVehicle } from '../../../test-helpers/seed';
import { ZipArchive } from '../../../test-helpers/zip-archive';
import { policyFingerprint } from '../../insurance/read';
import { noChanges, writeStatement } from '../../insurance/write-statement';
import {
  GoogleSheetsService,
  SHEET_HEADERS,
  SHEET_TABS,
} from '../../providers/services/google-sheets-service';
import { backupService } from '../backup';
import { backupColumns, coerceRow } from '../backup-format';
import { restoreService } from '../restore';

const TERM_DAYS = UNRELEASED_COLUMNS.insurance_terms;
const CAR_DAYS = UNRELEASED_COLUMNS.insurance_term_vehicles;
const TERM_DAY_SQL = ['start_day', 'end_day', 'cancelled_day', 'first_due_day'];
const CAR_DAY_SQL = ['added_day', 'removed_day'];
const NAMES_A_DAY_COLUMN = new RegExp(`\\b(${[...TERM_DAY_SQL, ...CAR_DAY_SQL].join('|')})\\b`);
const PLANTED = ['1901-02-03', '1901-04-05', '1901-06-07', '1901-08-09'] as const;
const LEGACY_TERM = 'id, start_date, end_date, cancelled_on, first_due_date, status, policy_number';
const LEGACY_CAR = 'term_id, vehicle_id, added_on, removed_on, premium_amount, position';
const MIGRATION_FILE =
  ACTIVE_DIALECT === 'pg'
    ? '../../../../drizzle-pg/0041_insurance_plain_days.sql'
    : '../../../../drizzle/0069_insurance_plain_days.sql';

type Row = Record<string, unknown>;
type Policy = { id: string; terms: Row[] };

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2020 });
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: '2023-01-01',
        endDate: '2024-01-01',
        policyNumber: 'P-1',
        totalCost: 1200,
        vehicleCoverage: { vehicleIds: [vehicleId] },
      },
    ],
  });
  expect(res.status, await res.clone().text()).toBe(201);
  await plantDays();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function plantDays() {
  await ctx.sql.run(
    'UPDATE insurance_terms SET start_day = ?, end_day = ?, cancelled_day = ?, first_due_day = ?',
    [...PLANTED]
  );
  await ctx.sql.run('UPDATE insurance_term_vehicles SET added_day = ?, removed_day = ?', [
    PLANTED[0],
    PLANTED[1],
  ]);
}

const csvOf = (archive: ZipArchive, name: string) =>
  archive.getEntry(name)?.getData().toString('utf8') ?? '';

const mentionsPlantedDay = (text: string) => PLANTED.some((day) => text.includes(day));

const rendered = (query: SQL) =>
  (ACTIVE_DIALECT === 'pg' ? new PgDialect() : new SQLiteSyncDialect()).sqlToQuery(query).sql;

const TARGETS = [
  /insert into "?insurance_terms"? \(([^)]*)\)/gi,
  /insert into "?insurance_term_vehicles"? \(([^)]*)\)/gi,
  /update "?insurance_terms"? set (.*?) where/gi,
  /update "?insurance_term_vehicles"? set (.*?) where/gi,
];

function writeTargets(statements: readonly string[]): string[][] {
  return TARGETS.map((pattern) =>
    statements.flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1] ?? ''))
  );
}

describe('unreleased plain-day insurance columns', () => {
  test('are real columns, and the backup format leaves out exactly those', () => {
    for (const [table, unreleased] of [
      [insuranceTerms, TERM_DAYS],
      [insuranceTermVehicles, CAR_DAYS],
    ] as const) {
      const all = Object.keys(getTableColumns(table));
      expect(all).toEqual(expect.arrayContaining([...unreleased]));
      expect(backupColumns(table)).toEqual(
        all.filter((column) => !(unreleased as readonly string[]).includes(column))
      );
      expect(Object.keys(releasedColumns(table))).toEqual(backupColumns(table));
    }
  });

  test('no generated insert, update or write guard for a term or a term car names them', () => {
    const changes = {
      ...noChanges(),
      termInserts: [{ id: 't-new', policyId: 'p-1', startDate: new Date(0), endDate: new Date(0) }],
      termUpdates: [{ key: { id: 't-old' }, set: { policyNumber: 'P-2' } }],
      tvInserts: [{ termId: 't-new', vehicleId: 'v-1', premiumAmount: 100, ordinal: 1 }],
      tvResets: [{ termId: 't-old', vehicleId: 'v-1', premiumAmount: 100, ordinal: 2 }],
    };
    const guard = { userId: 'u-1', policyId: 'p-1', fingerprint: 'f', activeCars: ['v-1'] };
    const statements = [
      writeStatement(changes, guard),
      policyFingerprint('p-1'),
      insertSelect(insuranceTerms, { id: 't-1', policyId: 'p-1' }, sql``),
      insertSelect(insuranceTermVehicles, { termId: 't-1', vehicleId: 'v-1' }, sql``),
    ].map(rendered);
    const db = appContext().asyncDb;
    const drizzleInserts = [
      db
        .insert(insuranceTerms)
        .values({ id: 't-1', policyId: 'p-1', startDate: new Date(0), endDate: new Date(0) })
        .toSQL().sql,
      db.insert(insuranceTermVehicles).values({ termId: 't-1', vehicleId: 'v-1' }).toSQL().sql,
    ];
    for (const text of [...statements, ...drizzleInserts])
      expect(text).not.toMatch(NAMES_A_DAY_COLUMN);
    expect(statements[0]).toMatch(/insert into "insurance_terms"/);
    expect(statements[0]).toMatch(/insert into "insurance_term_vehicles"/);
    expect(statements[0]).toContain('md5(');
  });

  test('the insurance write routes never write them', async () => {
    const created = await traceRequest(
      () =>
        ctx.authed('POST', '/api/v1/insurance', {
          company: 'Beta Mutual',
          terms: [
            {
              startDate: '2024-01-01',
              endDate: '2025-01-01',
              totalCost: 600,
              vehicleCoverage: { vehicleIds: [vehicleId] },
            },
          ],
        }),
      false
    );
    expect(created.status).toBe(201);
    const [policy] = await ctx.sql.all<{ id: string }>(
      "SELECT id FROM insurance_policies WHERE company = 'Beta Mutual'"
    );
    const updated = await traceRequest(
      () =>
        ctx.authed('PUT', `/api/v1/insurance/${policy?.id}`, {
          company: 'Beta Mutual',
          terms: [
            {
              startDate: '2025-01-01',
              endDate: '2026-01-01',
              totalCost: 700,
              policyNumber: 'B-2',
              vehicleCoverage: { vehicleIds: [vehicleId] },
            },
          ],
        }),
      false
    );
    expect(updated.status).toBe(200);
    const targets = writeTargets([...created.sql, ...updated.sql]);
    expect(targets[0]?.length, 'term inserts traced').toBeGreaterThan(0);
    expect(targets[1]?.length, 'term car inserts traced').toBeGreaterThan(0);
    for (const target of targets.flat()) expect(target).not.toMatch(NAMES_A_DAY_COLUMN);
    expect(
      await ctx.sql.all(
        "SELECT t.start_day, t.end_day, t.cancelled_day, t.first_due_day, v.added_day, v.removed_day FROM insurance_terms t JOIN insurance_term_vehicles v ON v.term_id = t.id JOIN insurance_policies p ON p.id = t.policy_id WHERE p.company = 'Beta Mutual'"
      )
    ).toEqual([
      {
        start_day: null,
        end_day: null,
        cancelled_day: null,
        first_due_day: null,
        added_day: null,
        removed_day: null,
      },
    ]);
  });

  test('stay out of the exported CSVs even when the database holds a value', async () => {
    const archive = new ZipArchive(await backupService.exportAsZip(ctx.user.id));
    for (const [file, table, unreleased] of [
      ['insurance_terms.csv', insuranceTerms, TERM_DAYS],
      ['insurance_term_vehicles.csv', insuranceTermVehicles, CAR_DAYS],
    ] as const) {
      const csv = csvOf(archive, file);
      const header = (csv.split('\n')[0] ?? '').split(',').map((cell) => cell.replaceAll('"', ''));
      expect(header, file).toEqual(backupColumns(table));
      expect(header.filter((column) => (unreleased as readonly string[]).includes(column))).toEqual(
        []
      );
      expect(mentionsPlantedDay(csv), file).toBe(false);
    }
  });

  test('restore input that carries day values restores the legacy dates and leaves the day columns empty', async () => {
    const legacyTerms = await ctx.sql.all(`SELECT ${LEGACY_TERM} FROM insurance_terms ORDER BY id`);
    const legacyCars = await ctx.sql.all(
      `SELECT ${LEGACY_CAR} FROM insurance_term_vehicles ORDER BY term_id, vehicle_id`
    );
    const archive = new ZipArchive(await backupService.exportAsZip(ctx.user.id));
    const forge = (file: string, days: readonly string[]) => {
      const rows = parse(csvOf(archive, file), { columns: true }) as Row[];
      const forged = rows.map((row) => ({
        ...row,
        ...Object.fromEntries(days.map((day, i) => [day, PLANTED[i]])),
      }));
      expect(forged.length, file).toBeGreaterThan(0);
      archive.updateFile(file, Buffer.from(stringify(forged, { header: true, quoted: true })));
    };
    forge('insurance_terms.csv', TERM_DAYS);
    forge('insurance_term_vehicles.csv', CAR_DAYS);
    expect(csvOf(archive, 'insurance_terms.csv').split('\n')[0]).toContain('"startDay"');
    expect(csvOf(archive, 'insurance_term_vehicles.csv').split('\n')[0]).toContain('"removedDay"');

    const result = await restoreService.restoreFromBackup(
      ctx.user.id,
      archive.toBuffer(),
      'replace'
    );
    expect(result.success, JSON.stringify(result)).toBe(true);

    expect(await ctx.sql.all(`SELECT ${LEGACY_TERM} FROM insurance_terms ORDER BY id`)).toEqual(
      legacyTerms
    );
    expect(
      await ctx.sql.all(
        `SELECT ${LEGACY_CAR} FROM insurance_term_vehicles ORDER BY term_id, vehicle_id`
      )
    ).toEqual(legacyCars);
    expect(await ctx.sql.all(`SELECT ${TERM_DAY_SQL.join(', ')} FROM insurance_terms`)).toEqual([
      { start_day: null, end_day: null, cancelled_day: null, first_due_day: null },
    ]);
    expect(
      await ctx.sql.all(`SELECT ${CAR_DAY_SQL.join(', ')} FROM insurance_term_vehicles`)
    ).toEqual([{ added_day: null, removed_day: null }]);
  });

  test('restore coercion drops day keys from incoming rows', () => {
    const term = coerceRow(
      { id: 't-1', policyId: 'p-1', ...Object.fromEntries(TERM_DAYS.map((d) => [d, PLANTED[0]])) },
      insuranceTerms
    );
    const car = coerceRow(
      { termId: 't-1', vehicleId: 'v-1', addedDay: PLANTED[0], removedDay: PLANTED[1] },
      insuranceTermVehicles
    );
    for (const day of TERM_DAYS) expect(Object.keys(term)).not.toContain(day);
    for (const day of CAR_DAYS) expect(Object.keys(car)).not.toContain(day);
    expect(term.id).toBe('t-1');
    expect(car.vehicleId).toBe('v-1');
  });

  test('stay out of the Google Sheets mirror', async () => {
    for (const unreleased of [...TERM_DAYS, ...CAR_DAYS]) {
      expect(SHEET_HEADERS.insuranceTerms as readonly string[]).not.toContain(unreleased);
      expect(SHEET_HEADERS.insuranceTermVehicles as readonly string[]).not.toContain(unreleased);
    }
    const grids = await sheetsGrids();
    for (const tab of [SHEET_TABS.insuranceTerms, SHEET_TABS.insuranceTermVehicles]) {
      const grid = grids?.get(tab) ?? [];
      expect(grid.length, tab).toBe(2);
      expect(mentionsPlantedDay(JSON.stringify(grid)), tab).toBe(false);
    }
  });

  test('stay out of the insurance API, which keeps every legacy owner-term field', async () => {
    const res = await ctx.authed('GET', '/api/v1/insurance');
    const body = await json<DataEnvelope<Policy[]>>(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    const terms = body.data.flatMap((policy) => policy.terms);
    expect(terms).toHaveLength(1);
    const term = terms[0] as Row;
    expect(Object.keys(term).sort()).toEqual(
      [
        'id',
        'policyId',
        'startDate',
        'endDate',
        'policyNumber',
        'coverageDescription',
        'deductibleAmount',
        'coverageLimit',
        'agentName',
        'agentPhone',
        'agentEmail',
        'totalCost',
        'monthlyCost',
        'premiumFrequency',
        'paymentAmount',
        'status',
        'cancelledOn',
        'premiumTotal',
        'paymentPlan',
        'firstDueDate',
        'feesTotal',
        'refundTotal',
        'policyNumberOverride',
        'coverageNotes',
        'createdAt',
        'updatedAt',
        'premiumSplit',
        'premiumShares',
        'vehicles',
        'coverages',
        'discounts',
      ].sort()
    );
    expect(term).toEqual({
      id: expect.any(String),
      policyId: body.data[0]?.id,
      startDate: '2023-01-01T00:00:00.000Z',
      endDate: '2024-01-01T00:00:00.000Z',
      policyNumber: 'P-1',
      coverageDescription: null,
      deductibleAmount: null,
      coverageLimit: null,
      agentName: null,
      agentPhone: null,
      agentEmail: null,
      totalCost: 1200,
      monthlyCost: null,
      premiumFrequency: null,
      paymentAmount: null,
      status: 'active',
      cancelledOn: null,
      premiumTotal: 1200,
      paymentPlan: null,
      firstDueDate: '2023-01-01T00:00:00.000Z',
      feesTotal: null,
      refundTotal: 0,
      policyNumberOverride: null,
      coverageNotes: null,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      premiumSplit: null,
      premiumShares: [{ vehicleId, amount: 1200 }],
      vehicles: [
        { vehicleId, premiumAmount: 1200, addedOn: null, removedOn: null, lienholder: null },
      ],
      coverages: [],
      discounts: [],
    });
    expect(mentionsPlantedDay(JSON.stringify(body))).toBe(false);
  });
});

async function sheetsGrids() {
  const store = new FakeGoogleStore();
  const sheets = new GoogleSheetsService('fake-refresh-token', makeFakeSheetsClients(store));
  const info = await sheets.createOrUpdateVroomSpreadsheet(ctx.user.id, 'VROOM', 'Demo User');
  return store.spreadsheets.get(info.id)?.values;
}

const DAY_COLUMNS = [
  ...TERM_DAY_SQL.map((column) => ['insurance_terms', column]),
  ...CAR_DAY_SQL.map((column) => ['insurance_term_vehicles', column]),
] as const;

async function undoMigration() {
  for (const [table, column] of DAY_COLUMNS) {
    await ctx.sql.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
}

async function applyMigration() {
  const statements = readFileSync(join(import.meta.dir, MIGRATION_FILE), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
  for (const statement of statements) await ctx.sql.run(statement);
}

function backupTermQueries(
  userId: string,
  policyIds: string[],
  termIds: string[],
  columnsOf: typeof releasedColumns
) {
  const db = appContext().asyncDb;
  const terms = columnsOf(insuranceTerms) as ReturnType<
    typeof getTableColumns<typeof insuranceTerms>
  >;
  const cars = columnsOf(insuranceTermVehicles) as ReturnType<
    typeof getTableColumns<typeof insuranceTermVehicles>
  >;
  if (!dbCapabilities().oneStatement) {
    return [
      db.select(terms).from(insuranceTerms).where(inArray(insuranceTerms.policyId, policyIds)),
      db
        .select(cars)
        .from(insuranceTermVehicles)
        .where(inArray(insuranceTermVehicles.termId, termIds))
        .orderBy(insuranceTermVehicles.position),
    ].map((query) => query.getSQL());
  }
  const owned = sql`select ${insurancePolicies.id} from ${insurancePolicies} where ${insurancePolicies.userId} = ${userId}`;
  const ownedTerms = sql`select ${insuranceTerms.id} from ${insuranceTerms} where ${insuranceTerms.policyId} in (${owned})`;
  return [
    sql`select coalesce(json_agg(t), '[]') as rows from (${db
      .select(terms)
      .from(insuranceTerms)
      .where(sql`${insuranceTerms.policyId} in (${owned})`)}) t`,
    sql`select coalesce(json_agg(t order by t.position), '[]') as rows from (${db
      .select(cars)
      .from(insuranceTermVehicles)
      .where(sql`${insuranceTermVehicles.termId} in (${ownedTerms})`)}) t`,
  ];
}

async function planOf(query: SQL): Promise<string> {
  const db = appContext().asyncDb;
  if (ACTIVE_DIALECT === 'pg') {
    const rows = await rawAll<Row>(db, sql`explain (costs off) ${query}`);
    return rows.map((row) => String(Object.values(row)[0])).join('\n');
  }
  const rows = await rawAll<{ detail: string }>(db, sql`explain query plan ${query}`);
  return rows.map((row) => row.detail).join('\n');
}

async function rowKeys(query: SQL): Promise<string[]> {
  const rows = await rawAll<Row>(appContext().asyncDb, query);
  const decoded = dbCapabilities().oneStatement
    ? ((typeof rows[0]?.rows === 'string'
        ? JSON.parse(rows[0].rows as string)
        : rows[0]?.rows) as Row[])
    : rows;
  return decoded.map((row) =>
    'term_id' in row || 'termId' in row
      ? `${row.term_id ?? row.termId}/${row.vehicle_id ?? row.vehicleId}`
      : String(row.id)
  );
}

async function backupReadsOrder(userId: string, columnsOf: typeof releasedColumns) {
  const policyIds = (
    await ctx.sql.all<{ id: string }>('SELECT id FROM insurance_policies WHERE user_id = ?', [
      userId,
    ])
  ).map((row) => row.id);
  const termIds = (
    await ctx.sql.all<{ id: string }>(
      `SELECT id FROM insurance_terms WHERE policy_id IN (${policyIds.map(() => '?').join(', ')})`,
      policyIds
    )
  ).map((row) => row.id);
  const queries = backupTermQueries(userId, policyIds, termIds, columnsOf);
  return {
    plans: await Promise.all(queries.map(planOf)),
    order: await Promise.all(queries.map(rowKeys)),
  };
}

async function seedTermsOutOfOrder() {
  const [first] = await ctx.sql.all<{ id: string }>('SELECT id FROM insurance_policies');
  await ctx.sql.run(
    "INSERT INTO insurance_policies (id, user_id, company) VALUES ('pol-z', ?, 'Zeta Mutual')",
    [ctx.user.id]
  );
  const terms = [
    ['term-m', 'pol-z', 1735689600, 1767225600],
    ['term-c', first?.id, 1640995200, 1672531200],
    ['term-x', 'pol-z', 1672531200, 1704067200],
    ['term-a', first?.id, 1704067200, 1735689600],
  ] as const;
  for (const [id, policyId, start, end] of terms) {
    await ctx.sql.run(
      'INSERT INTO insurance_terms (id, policy_id, start_date, end_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [id, policyId ?? '', start, end, start, start]
    );
  }
  for (const [termId, position] of [
    ['term-x', 70],
    ['term-a', 40],
    ['term-m', 90],
    ['term-c', 50],
  ] as const) {
    await ctx.sql.run(
      'INSERT INTO insurance_term_vehicles (term_id, vehicle_id, position) VALUES (?, ?, ?)',
      [termId, vehicleId, position]
    );
  }
  await plantDays();
}

function csvKeys(archive: ZipArchive, file: string): string[] {
  const rows = parse(csvOf(archive, file), { columns: true }) as Row[];
  return rows.map((row) => ('termId' in row ? `${row.termId}/${row.vehicleId}` : String(row.id)));
}

function gridKeys(grid: readonly (string | number | boolean)[][], car: boolean): string[] {
  const [header = [], ...rows] = grid;
  const at = (name: string) => header.indexOf(name);
  return rows.map((row) =>
    car ? `${row[at('termId')]}/${row[at('vehicleId')]}` : String(row[at('id')])
  );
}

describe('legacy row order across the plain-day migration', () => {
  test('the backup CSVs and the Sheets mirror keep the order the reads had before it', async () => {
    await seedTermsOutOfOrder();
    await undoMigration();
    let before: Awaited<ReturnType<typeof backupReadsOrder>>;
    try {
      before = await backupReadsOrder(ctx.user.id, releasedColumns);
    } finally {
      await applyMigration();
    }
    const after = await backupReadsOrder(ctx.user.id, getTableColumns);
    expect(after.plans).toEqual(before.plans);
    expect(after.order).toEqual(before.order);
    expect(before.order[0]).toHaveLength(5);
    expect(before.order[1]).toHaveLength(5);

    const archive = new ZipArchive(await backupService.exportAsZip(ctx.user.id));
    expect(csvKeys(archive, 'insurance_terms.csv')).toEqual(before.order[0] ?? []);
    expect(csvKeys(archive, 'insurance_term_vehicles.csv')).toEqual(before.order[1] ?? []);

    const grids = await sheetsGrids();
    expect(gridKeys(grids?.get(SHEET_TABS.insuranceTerms) ?? [], false)).toEqual(
      before.order[0] ?? []
    );
    expect(gridKeys(grids?.get(SHEET_TABS.insuranceTermVehicles) ?? [], true)).toEqual(
      before.order[1] ?? []
    );
  });
});
