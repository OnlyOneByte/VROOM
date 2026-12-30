import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { getTableColumns } from 'drizzle-orm';
import { insuranceTerms, insuranceTermVehicles, UNRELEASED_COLUMNS } from '../../../db/schema';
import { FakeGoogleStore, makeFakeSheetsClients } from '../../../test-helpers/fake-google-clients';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { ZipArchive } from '../../../test-helpers/zip-archive';
import {
  GoogleSheetsService,
  SHEET_HEADERS,
  SHEET_TABS,
} from '../../providers/services/google-sheets-service';
import { backupService } from '../backup';
import { backupColumns } from '../backup-format';
import { restoreService } from '../restore';

const TERM_DAYS = UNRELEASED_COLUMNS.insurance_terms;
const CAR_DAYS = UNRELEASED_COLUMNS.insurance_term_vehicles;
const PLANTED = ['1901-02-03', '1901-04-05', '1901-06-07', '1901-08-09'] as const;
const LEGACY_TERM = 'id, start_date, end_date, cancelled_on, first_due_date, status, policy_number';
const LEGACY_CAR = 'term_id, vehicle_id, added_on, removed_on, premium_amount, position';

type Row = Record<string, unknown>;
type Policy = { id: string; terms: Row[] };

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2020 });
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
  await ctx.sql.run(
    'UPDATE insurance_terms SET start_day = ?, end_day = ?, cancelled_day = ?, first_due_day = ?',
    [...PLANTED]
  );
  await ctx.sql.run('UPDATE insurance_term_vehicles SET added_day = ?, removed_day = ?', [
    PLANTED[0],
    PLANTED[1],
  ]);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const csvOf = (archive: ZipArchive, name: string) =>
  archive.getEntry(name)?.getData().toString('utf8') ?? '';

const mentionsPlantedDay = (text: string) => PLANTED.some((day) => text.includes(day));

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
    }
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

  test('a restore keeps the legacy dates and leaves the day columns empty', async () => {
    const legacyTerms = await ctx.sql.all(`SELECT ${LEGACY_TERM} FROM insurance_terms ORDER BY id`);
    const legacyCars = await ctx.sql.all(
      `SELECT ${LEGACY_CAR} FROM insurance_term_vehicles ORDER BY term_id, vehicle_id`
    );
    const zip = await backupService.exportAsZip(ctx.user.id);
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);

    expect(await ctx.sql.all(`SELECT ${LEGACY_TERM} FROM insurance_terms ORDER BY id`)).toEqual(
      legacyTerms
    );
    expect(
      await ctx.sql.all(
        `SELECT ${LEGACY_CAR} FROM insurance_term_vehicles ORDER BY term_id, vehicle_id`
      )
    ).toEqual(legacyCars);
    expect(
      await ctx.sql.all(
        'SELECT start_day, end_day, cancelled_day, first_due_day FROM insurance_terms'
      )
    ).toEqual([{ start_day: null, end_day: null, cancelled_day: null, first_due_day: null }]);
    expect(await ctx.sql.all('SELECT added_day, removed_day FROM insurance_term_vehicles')).toEqual(
      [{ added_day: null, removed_day: null }]
    );
  });

  test('stay out of the Google Sheets mirror', async () => {
    for (const unreleased of [...TERM_DAYS, ...CAR_DAYS]) {
      expect(SHEET_HEADERS.insuranceTerms as readonly string[]).not.toContain(unreleased);
      expect(SHEET_HEADERS.insuranceTermVehicles as readonly string[]).not.toContain(unreleased);
    }
    const store = new FakeGoogleStore();
    const sheets = new GoogleSheetsService('fake-refresh-token', makeFakeSheetsClients(store));
    const info = await sheets.createOrUpdateVroomSpreadsheet(ctx.user.id, 'VROOM', 'Demo User');
    const grids = store.spreadsheets.get(info.id)?.values;
    for (const tab of [SHEET_TABS.insuranceTerms, SHEET_TABS.insuranceTermVehicles]) {
      const grid = grids?.get(tab) ?? [];
      expect(grid.length, tab).toBe(2);
      expect(mentionsPlantedDay(JSON.stringify(grid)), tab).toBe(false);
    }
  });

  test('stay out of the insurance API', async () => {
    const res = await ctx.authed('GET', '/api/v1/insurance');
    const body = await json<DataEnvelope<Policy[]>>(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    const terms = body.data.flatMap((policy) => policy.terms);
    expect(terms).toHaveLength(1);
    for (const term of terms) {
      for (const unreleased of TERM_DAYS) expect(Object.keys(term)).not.toContain(unreleased);
      for (const car of term.vehicles as Row[]) {
        for (const unreleased of CAR_DAYS) expect(Object.keys(car)).not.toContain(unreleased);
      }
    }
    expect(mentionsPlantedDay(JSON.stringify(body))).toBe(false);
  });
});
