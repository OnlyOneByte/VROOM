import { describe, expect, test } from 'bun:test';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { expenses } from '../../../db/schema';
import { type DataEnvelope, json, useTestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { ZipArchive } from '../../../test-helpers/zip-archive';
import { readZipEntries } from '../../../utils/zip';
import { SHEET_HEADERS } from '../../providers/services/google-sheets-service';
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

const app = useTestApp();

type Row = Record<string, string>;

function expenseCsv(zip: Buffer): Row[] {
  const entry = readZipEntries(zip, new Set(['expenses.csv'])).get('expenses.csv');
  return parse(Buffer.from(entry ?? new Uint8Array()).toString('utf-8'), { columns: true });
}

function headerOf(zip: Buffer): string[] {
  const entry = readZipEntries(zip, new Set(['expenses.csv'])).get('expenses.csv');
  const [header] = parse(Buffer.from(entry ?? new Uint8Array()).toString('utf-8'), {
    to_line: 1,
  }) as string[][];
  return header ?? [];
}

function withExpenseRows(zip: Buffer, rows: Row[]): Buffer {
  const rebuilt = new ZipArchive();
  for (const [name, data] of readZipEntries(zip)) {
    const replaced = name === 'expenses.csv' ? stringify(rows, { header: true }) : null;
    rebuilt.addFile(name, replaced === null ? Buffer.from(data) : Buffer.from(replaced, 'utf-8'));
  }
  return rebuilt.toBuffer();
}

async function attributedExpense(): Promise<{ vehicleId: string; expenseId: string }> {
  const vehicleId = await seedVehicle(app(), { make: 'Honda', model: 'Civic', year: 2021 });
  const res = await app().authed('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'misc',
    expenseAmount: 15,
    date: '2024-06-01T00:00:00.000Z',
  });
  const expenseId = (await json<DataEnvelope<{ id: string }>>(res)).data.id;
  await app().sql.run('UPDATE expenses SET created_by_deleted_at = ? WHERE id = ?', [
    ATTRIBUTED_AT,
    expenseId,
  ]);
  return { vehicleId, expenseId };
}

async function storedAttribution(expenseId: string): Promise<unknown> {
  const row = (await app().sql.get(
    'SELECT created_by_deleted_at AS attributed FROM expenses WHERE id = ?',
    [expenseId]
  )) as { attributed: unknown } | undefined;
  return row?.attributed;
}

describe('the former-member attribution column stays out of the backup format', () => {
  test('an empty ZIP backup writes the released expenses.csv header', async () => {
    expect(headerOf(await backupService.exportAsZip(app().user.id))).toEqual(
      RELEASED_ZIP_EXPENSE_HEADER
    );
  });

  test('a ZIP backup leaves the column out even when a row has it set', async () => {
    const { expenseId } = await attributedExpense();
    const zip = await backupService.exportAsZip(app().user.id);
    expect(headerOf(zip)).toEqual(RELEASED_ZIP_EXPENSE_HEADER);
    expect(expenseCsv(zip).map((row) => row.id)).toEqual([expenseId]);
  });

  test('the Sheets Expenses header is the released one', () => {
    expect([...SHEET_HEADERS.expenses] as string[]).toEqual(RELEASED_SHEET_EXPENSE_HEADER);
  });

  test('restoring a ZIP whose expense rows carry the column stores it as null', async () => {
    const { expenseId } = await attributedExpense();
    const zip = await backupService.exportAsZip(app().user.id);
    const rows = expenseCsv(zip).map((row) => ({
      ...row,
      [ATTRIBUTION]: '2024-01-01T00:00:00.000Z',
    }));
    const result = await restoreService.restoreFromBackup(
      app().user.id,
      withExpenseRows(zip, rows),
      'replace'
    );
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await storedAttribution(expenseId)).toBeNull();
  });

  test('a backup row read from either source drops the column before it is written', () => {
    const coerced = coerceRow(
      { id: 'e1', [ATTRIBUTION]: '2024-01-01T00:00:00.000Z', createdBy: 'u2' },
      expenses
    );
    expect(ATTRIBUTION in coerced).toBe(false);
    expect(coerced.createdBy).toBe('u2');
  });
});

describe('the former-member attribution column stays out of expense responses', () => {
  test('the list and detail responses omit it even when it is set', async () => {
    const { vehicleId, expenseId } = await attributedExpense();
    const list = await app().authed('GET', `/api/v1/expenses?vehicleId=${vehicleId}`);
    const listed = (await json<DataEnvelope<Record<string, unknown>[]>>(list)).data;
    expect(listed.map((row) => row.id)).toEqual([expenseId]);
    expect(listed.every((row) => !(ATTRIBUTION in row))).toBe(true);
    const detail = await app().authed('GET', `/api/v1/expenses/${expenseId}`);
    const shown = (await json<DataEnvelope<Record<string, unknown>>>(detail)).data;
    expect(shown.id).toBe(expenseId);
    expect(ATTRIBUTION in shown).toBe(false);
  });

  test('the split responses omit it', async () => {
    const a = await seedVehicle(app(), { make: 'Honda', model: 'Civic', year: 2021 });
    const b = await seedVehicle(app(), { make: 'Toyota', model: 'Camry', year: 2022 });
    const created = await app().authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [a, b] },
      category: 'maintenance',
      date: '2024-06-01T12:00:00.000Z',
      totalAmount: 12,
    });
    const split = (
      await json<DataEnvelope<{ groupId: string; siblings: Record<string, unknown>[] }>>(created)
    ).data;
    expect(split.siblings).toHaveLength(2);
    expect(split.siblings.every((leg) => !(ATTRIBUTION in leg))).toBe(true);
    await app().sql.run('UPDATE expenses SET created_by_deleted_at = ? WHERE group_id = ?', [
      ATTRIBUTED_AT,
      split.groupId,
    ]);
    const read = await app().authed('GET', `/api/v1/expenses/split/${split.groupId}`);
    const legs = (await json<DataEnvelope<{ siblings: Record<string, unknown>[] }>>(read)).data
      .siblings;
    expect(legs).toHaveLength(2);
    expect(legs.every((leg) => !(ATTRIBUTION in leg))).toBe(true);
  });
});
