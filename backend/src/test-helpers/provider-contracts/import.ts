import { describe, expect, test } from 'bun:test';
import {
  buildImportPlan,
  CsvImportError,
  type ImportableExpense,
  type ImportVehicle,
} from '../../api/expenses/import-csv';
import { CsvMappingError } from '../../api/expenses/import-mapping';
import {
  detectImportFormat,
  type ImportFormat,
  type ImportFormatOptions,
} from '../../api/expenses/import-mapping-presets';
import { DistanceUnit, VolumeUnit } from '../../types';

export interface ImportContractSubject {
  sample: string;
  rows: number;
  first: Pick<ImportableExpense, 'category' | 'expenseAmount' | 'mileage' | 'volume'> & {
    day: string;
  };
}

const VEHICLE: ImportVehicle = {
  id: 'veh-1',
  make: 'Honda',
  model: 'Civic',
  year: 2020,
  nickname: 'Daily Driver',
};

const OPTIONS: ImportFormatOptions = {
  mapping: { source: 'contract', columns: {}, dateFormat: 'iso', targetVehicle: 'Daily Driver' },
  targetUnitsFor: () => ({
    distanceUnit: DistanceUnit.MILES,
    volumeUnit: VolumeUnit.GALLONS_US,
  }),
  timeZone: 'UTC',
};

const NOT_AN_EXPORT = [
  'Date,Vehicle,Category,Amount,Notes\n2026-03-01,Daily Driver,fuel,40.00,x\n',
  'Date,Odometer,Amount,Notes\n2026-03-01,30000,40.00,x\n',
];

function expectUserFacingError(error: unknown): void {
  expect(error instanceof CsvMappingError || error instanceof CsvImportError).toBe(true);
  expect((error as Error).message).not.toBe('');
}

function plan(format: ImportFormat, text: string) {
  const native = format.toNativeCsv(text, OPTIONS);
  return buildImportPlan(native.csv, [VEHICLE], native.rowErrors, OPTIONS.timeZone);
}

function readyRows(format: ImportFormat, text: string): number {
  try {
    return plan(format, text).readyCount;
  } catch (error) {
    expectUserFacingError(error);
    return 0;
  }
}

function withoutLastLineEnd(sample: string): string {
  const lines = sample.trimEnd().split('\n');
  const last = lines.at(-1) ?? '';
  return [...lines.slice(0, -1), last.slice(0, Math.ceil(last.length / 2))].join('\n');
}

export function describeImportContract(
  name: string,
  format: ImportFormat,
  subject: ImportContractSubject,
  others: Record<string, ImportContractSubject>
): void {
  describe(`${name} import contract`, () => {
    test('it recognises its own export, and the registry picks it for that export', () => {
      expect(format.detect(subject.sample)).toBe(true);
      expect(detectImportFormat(subject.sample)?.id).toBe(format.id);
    });

    test("it does not claim another format's export, an unrelated CSV or an empty file", () => {
      for (const [id, other] of Object.entries(others)) {
        expect(format.detect(other.sample), id).toBe(false);
      }
      for (const text of NOT_AN_EXPORT) expect(format.detect(text), text).toBe(false);
      expect(format.detect('')).toBe(false);
    });

    test('its export imports as ready rows with no errors', () => {
      const result = plan(format, subject.sample);
      const errors = result.rows.filter((row) => row.status === 'error').map((row) => row.message);
      expect(errors).toEqual([]);
      expect(result.readyCount).toBe(subject.rows);
      for (const row of result.rows) expect(row.expense?.vehicleId).toBe(VEHICLE.id);
      const first = result.rows[0]?.expense;
      expect({
        category: first?.category,
        expenseAmount: first?.expenseAmount,
        mileage: first?.mileage,
        volume: first?.volume,
        day: first?.date.toISOString().slice(0, 10),
      }).toEqual(subject.first);
    });

    test('a file that is not its export imports nothing, or fails with a message', () => {
      for (const text of NOT_AN_EXPORT) expect(readyRows(format, text), text).toBe(0);
    });

    test('a file cut off mid-row never imports more than it should, and flags what it drops', () => {
      try {
        const result = plan(format, withoutLastLineEnd(subject.sample));
        expect(result.readyCount).toBeLessThanOrEqual(subject.rows);
        const notReady = result.rows.filter((row) => row.status === 'error');
        for (const row of notReady) expect(row.message ?? '').not.toBe('');
      } catch (error) {
        expectUserFacingError(error);
      }
    });
  });
}
