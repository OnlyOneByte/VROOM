import { describe, expect, spyOn, test } from 'bun:test';
import { parse } from 'csv-parse/sync';
import { CONFIG } from '../../../config';
import { expenses } from '../../../db/schema';
import { FakeGoogleStore, makeFakeSheetsClients } from '../../../test-helpers/fake-google-clients';
import { type DataEnvelope, json, useTestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { readZipEntries } from '../../../utils/zip';
import * as sheetsModule from '../../providers/services/google-sheets-service';
import { backupService } from '../backup';
import { coerceRow } from '../backup-format';
import { restoreService } from '../restore';

const RELEASED_ZIP_EXPENSE_HEADER = [
  'id',
  'vehicleId',
  'category',
  'tags',
  'date',
  'mileage',
  'description',
  'location',
  'createdAt',
  'updatedAt',
  'expenseAmount',
  'volume',
  'fuelType',
  'chargerType',
  'missedFillup',
  'userId',
  'createdBy',
  'paidByDriverId',
  'groupId',
  'groupTotal',
  'splitMethod',
  'sourceType',
  'sourceId',
  'clientId',
  'latE6',
  'lngE6',
  'locPrecision',
];

const RELEASED_SHEET_EXPENSE_HEADER = [
  'id',
  'vehicleId',
  'userId',
  'createdBy',
  'clientId',
  'tags',
  'category',
  'expenseAmount',
  'volume',
  'fuelType',
  'chargerType',
  'missedFillup',
  'date',
  'mileage',
  'description',
  'location',
  'groupId',
  'groupTotal',
  'splitMethod',
  'sourceType',
  'sourceId',
  'paidByDriverId',
  'latE6',
  'lngE6',
  'locPrecision',
  'createdAt',
  'updatedAt',
];

const ATTRIBUTION = 'createdByDeletedAt';
const ATTRIBUTED_AT = 1_700_000_500;
const ATTRIBUTED_ISO = new Date(ATTRIBUTED_AT * 1000).toISOString();

const app = useTestApp();

type Row = Record<string, unknown>;
type Split = { groupId: string; siblings: Row[] };

const withAttributionAfterCreatedBy = (header: readonly string[]) =>
  header.flatMap((column) => (column === 'createdBy' ? [column, ATTRIBUTION] : [column]));

function expenseCsv(zip: Buffer): string {
  const entry = readZipEntries(zip, new Set(['expenses.csv'])).get('expenses.csv');
  return Buffer.from(entry ?? new Uint8Array()).toString('utf-8');
}

function headerOf(zip: Buffer): string[] {
  const [header] = parse(expenseCsv(zip), { to_line: 1 }) as string[][];
  return header ?? [];
}

const car = (make: string) => seedVehicle(app(), { make, model: 'Test', year: 2021 });

async function createExpense(vehicleId: string): Promise<string> {
  const res = await app().authed('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'misc',
    expenseAmount: 15,
    date: '2024-06-01T00:00:00.000Z',
  });
  expect(res.status, await res.clone().text()).toBe(201);
  const created = (await json<DataEnvelope<Row>>(res)).data;
  expect(created[ATTRIBUTION]).toBeNull();
  return String(created.id);
}

async function attribute(where: 'id' | 'group_id', value: string): Promise<void> {
  await app().sql.run(
    `UPDATE expenses SET created_by = NULL, created_by_deleted_at = ? WHERE ${where} = ?`,
    [ATTRIBUTED_AT, value]
  );
}

async function attributedExpense(): Promise<{ vehicleId: string; expenseId: string }> {
  const vehicleId = await car('Honda');
  const expenseId = await createExpense(vehicleId);
  await attribute('id', expenseId);
  return { vehicleId, expenseId };
}

async function storedAttribution(): Promise<Record<string, number | null>> {
  const rows = (await app().sql.all(
    'SELECT id, created_by_deleted_at AS attributed FROM expenses ORDER BY id'
  )) as { id: string; attributed: unknown }[];
  return Object.fromEntries(
    rows.map((row) => [row.id, row.attributed == null ? null : Number(row.attributed)])
  );
}

async function detail(expenseId: string): Promise<Row> {
  const res = await app().authed('GET', `/api/v1/expenses/${expenseId}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Row>>(res)).data;
}

async function listed(query: string): Promise<Row[]> {
  const res = await app().authed('GET', `/api/v1/expenses${query}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Row[]>>(res)).data;
}

const attributionById = (rows: Row[]) =>
  Object.fromEntries(rows.map((row) => [String(row.id), row[ATTRIBUTION]]));

async function createSplit(vehicleIds: string[]): Promise<Split> {
  const res = await app().authed('POST', '/api/v1/expenses/split', {
    splitConfig: { method: 'even', vehicleIds },
    category: 'maintenance',
    date: '2024-06-01T12:00:00.000Z',
    totalAmount: 30,
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await json<DataEnvelope<Split>>(res)).data;
}

async function sheetsMirror(): Promise<{
  svc: sheetsModule.GoogleSheetsService;
  store: FakeGoogleStore;
  spreadsheetId: string;
}> {
  const store = new FakeGoogleStore();
  const svc = new sheetsModule.GoogleSheetsService(
    'fake-refresh-token',
    makeFakeSheetsClients(store)
  );
  const info = await svc.createOrUpdateVroomSpreadsheet(app().user.id, 'VROOM', 'Owner');
  await app().sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES ('prov-sheets', ?, 'storage', 'google-drive', 'Drive', 'x', 'active')`,
    [app().user.id]
  );
  await app().sql.run(
    `INSERT INTO user_preferences (user_id, backup_config) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET backup_config = excluded.backup_config`,
    [
      app().user.id,
      JSON.stringify({ providers: { 'prov-sheets': { sheetsSpreadsheetId: info.id } } }),
    ]
  );
  return { svc, store, spreadsheetId: info.id };
}

async function restoreFromMirror(svc: sheetsModule.GoogleSheetsService): Promise<void> {
  const spy = spyOn(sheetsModule, 'createSheetsServiceForProvider').mockResolvedValue(svc);
  try {
    const result = await restoreService.restoreFromSheets(app().user.id, 'prov-sheets', 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
  } finally {
    spy.mockRestore();
  }
}

function asReleasedMirror(store: FakeGoogleStore, spreadsheetId: string): void {
  const sheet = store.spreadsheets.get(spreadsheetId);
  const grid = sheet?.values.get(sheetsModule.SHEET_TABS.expenses) ?? [];
  const at = (grid[0] ?? []).indexOf(ATTRIBUTION);
  expect(at).toBeGreaterThanOrEqual(0);
  sheet?.values.set(
    sheetsModule.SHEET_TABS.expenses,
    grid.map((row) => row.filter((_, column) => column !== at))
  );
  const metadata = sheet?.values.get(sheetsModule.SHEET_METADATA_TAB) ?? [];
  sheet?.values.set(sheetsModule.SHEET_METADATA_TAB, [
    metadata[0] ?? [],
    ['4.0.0', ...(metadata[1] ?? []).slice(1)],
  ]);
}

describe('expense responses carry the former-member attribution', () => {
  test('a normal expense shows it as null in the detail and list responses', async () => {
    const vehicleId = await car('Honda');
    const expenseId = await createExpense(vehicleId);
    expect(await detail(expenseId)).toMatchObject({ id: expenseId, [ATTRIBUTION]: null });
    expect(attributionById(await listed(`?vehicleId=${vehicleId}`))).toEqual({
      [expenseId]: null,
    });
    expect(attributionById(await listed(''))).toEqual({ [expenseId]: null });
  });

  test('an attributed expense shows its stored time in the detail and list responses', async () => {
    const { vehicleId, expenseId } = await attributedExpense();
    const plain = await createExpense(vehicleId);
    expect(await detail(expenseId)).toMatchObject({
      id: expenseId,
      createdBy: null,
      [ATTRIBUTION]: ATTRIBUTED_ISO,
    });
    const expected = { [expenseId]: ATTRIBUTED_ISO, [plain]: null };
    expect(attributionById(await listed(`?vehicleId=${vehicleId}`))).toEqual(expected);
    expect(attributionById(await listed(''))).toEqual(expected);
  });

  test('split create and read responses carry it on every leg', async () => {
    const split = await createSplit([await car('Honda'), await car('Toyota')]);
    expect(split.siblings).toHaveLength(2);
    expect(split.siblings.map((leg) => leg[ATTRIBUTION])).toEqual([null, null]);
    await attribute('group_id', split.groupId);
    const res = await app().authed('GET', `/api/v1/expenses/split/${split.groupId}`);
    const legs = (await json<DataEnvelope<Split>>(res)).data.siblings;
    expect(legs.map((leg) => leg[ATTRIBUTION])).toEqual([ATTRIBUTED_ISO, ATTRIBUTED_ISO]);
  });

  test('reallocating a split keeps the stored attribution on the legs it retains', async () => {
    const [a, b, c] = [await car('Honda'), await car('Toyota'), await car('Mazda')];
    const split = await createSplit([a, b, c]);
    await attribute('group_id', split.groupId);
    const legOn = (vehicleId: string) =>
      String(split.siblings.find((leg) => leg.vehicleId === vehicleId)?.id);
    const res = await app().authed('PUT', `/api/v1/expenses/split/${split.groupId}`, {
      splitConfig: {
        method: 'percentage',
        allocations: [
          { vehicleId: a, percentage: 70 },
          { vehicleId: b, percentage: 30 },
        ],
      },
      totalAmount: 50,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const legs = (await json<DataEnvelope<Split>>(res)).data.siblings;
    expect(
      Object.fromEntries(legs.map((leg) => [leg.id, [leg.expenseAmount, leg[ATTRIBUTION]]]))
    ).toEqual({ [legOn(a)]: [35, ATTRIBUTED_ISO], [legOn(b)]: [15, ATTRIBUTED_ISO] });
    expect(await storedAttribution()).toEqual({
      [legOn(a)]: ATTRIBUTED_AT,
      [legOn(b)]: ATTRIBUTED_AT,
    });
  });
});

describe('the backup format carries the former-member attribution', () => {
  test('backups are written as format 4.1.0', () => {
    expect(CONFIG.backup.currentVersion).toBe('4.1.0');
  });

  test('a ZIP backup adds the column to the released expenses.csv header', async () => {
    expect(headerOf(await backupService.exportAsZip(app().user.id))).toEqual(
      withAttributionAfterCreatedBy(RELEASED_ZIP_EXPENSE_HEADER)
    );
  });

  test('a ZIP backup round-trips a set attribution and an empty one', async () => {
    const { vehicleId, expenseId } = await attributedExpense();
    const plain = await createExpense(vehicleId);
    const zip = await backupService.exportAsZip(app().user.id);
    const rows = parse(expenseCsv(zip), { columns: true }) as Record<string, string>[];
    expect(Object.fromEntries(rows.map((row) => [row.id, row[ATTRIBUTION]]))).toEqual({
      [expenseId]: ATTRIBUTED_ISO,
      [plain]: '',
    });
    await app().sql.run('UPDATE expenses SET created_by_deleted_at = NULL');
    const result = await restoreService.restoreFromBackup(app().user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await storedAttribution()).toEqual({ [expenseId]: ATTRIBUTED_AT, [plain]: null });
  });

  test('the Sheets Expenses header adds the column to the released one', () => {
    expect([...sheetsModule.SHEET_HEADERS.expenses] as string[]).toEqual(
      withAttributionAfterCreatedBy(RELEASED_SHEET_EXPENSE_HEADER)
    );
  });

  test('a Google Sheets mirror round-trips it', async () => {
    const { vehicleId, expenseId } = await attributedExpense();
    const plain = await createExpense(vehicleId);
    const { svc } = await sheetsMirror();
    await app().sql.run('UPDATE expenses SET created_by_deleted_at = NULL');
    await restoreFromMirror(svc);
    expect(await storedAttribution()).toEqual({ [expenseId]: ATTRIBUTED_AT, [plain]: null });
  });

  test('a Sheets mirror written before the column still restores, with no attribution', async () => {
    const vehicleId = await car('Honda');
    const first = await createExpense(vehicleId);
    const second = await createExpense(vehicleId);
    const { svc, store, spreadsheetId } = await sheetsMirror();
    asReleasedMirror(store, spreadsheetId);
    await attribute('id', first);
    await restoreFromMirror(svc);
    expect(await storedAttribution()).toEqual({ [first]: null, [second]: null });
  });

  test('a backup row read from either source keeps the column as a time', () => {
    const coerced = coerceRow({ id: 'e1', [ATTRIBUTION]: ATTRIBUTED_ISO, createdBy: '' }, expenses);
    expect(coerced[ATTRIBUTION]).toEqual(new Date(ATTRIBUTED_ISO));
    expect(coerceRow({ id: 'e2', [ATTRIBUTION]: '' }, expenses)[ATTRIBUTION]).toBeNull();
  });
});
