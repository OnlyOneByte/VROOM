import { describe, expect, test } from 'bun:test';
import { buildImportPlan, type ImportVehicle } from '../import-csv';

const VEHICLES: ImportVehicle[] = [
  { id: 'v1', make: 'Honda', model: 'Fit', year: 2020, nickname: 'Daily' },
];
const CSV =
  'date,vehicle,category,amount,description\n2026-03-02T12:00:00Z,Daily,maintenance,500,c\n';

describe('import dedupe keys do not depend on the currency scale', () => {
  test.each([1, 100, 1000])(
    'a row of 500 at scale %d keeps the key earlier imports stored',
    (scale) => {
      const [row] = buildImportPlan(CSV, VEHICLES, new Map(), 'UTC', scale).rows;
      expect(row?.expense?.expenseAmount).toBe(500 * scale);
      expect(row?.expense?.clientId).toBe('csv:0745b8188cbf1431afacbe0fbd508c69');
      expect(row?.aliasClientId).toBe('csv:874db9332c42baa35b2f5220c16293e4');
    }
  );

  test('3-decimal amounts that differ in the third digit get different keys', () => {
    const csv =
      'date,vehicle,category,amount\n2026-03-01,Daily,misc,12.345\n2026-03-01,Daily,misc,12.346\n';
    const rows = buildImportPlan(csv, VEHICLES, new Map(), 'UTC', 1000).rows;
    expect(rows.map((r) => r.expense?.expenseAmount)).toEqual([12345, 12346]);
    expect(rows[0]?.expense?.clientId).not.toBe(rows[1]?.expense?.clientId);
  });
});
