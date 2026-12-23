import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { EXPENSE_CATEGORIES, type ExpenseCategory } from '../../db/types';
import { DistanceUnit, VolumeUnit } from '../../types';
import { csvDelimiter } from '../../utils/csv-delimiter';
import { convertDistance, convertVolume } from '../../utils/unit-conversions';
import { readsAsImportDate } from './import-csv';
import { buildCalendarDate, buildImportDate } from './local-date';

export type NativeField =
  | 'date'
  | 'vehicle'
  | 'category'
  | 'amount'
  | 'mileage'
  | 'volume'
  | 'fuelType'
  | 'description'
  | 'tags'
  | 'missedFillup';

export type ImportDateFormat = 'iso' | 'mdy' | 'dmy' | 'epoch';

export const CSV_ACCEPT = ['.csv', 'text/csv'];

export interface ColumnMapping {
  source?: string;
  columns: Partial<Record<NativeField, string>>;
  targetVehicle?: string;
  dateFormat: ImportDateFormat;
  dateFormatPicked?: boolean;
  presetDates?: PresetDates;
  dateParts?: DateParts;
  joinTrailingCells?: boolean;
  nonFuelDescription?: string;
  sourceVehicleColumn?: string;
  distanceUnit?: DistanceUnit;
  volumeUnit?: VolumeUnit;
  categoryMap?: Record<string, ExpenseCategory>;
  defaultCategory?: ExpenseCategory;
}

export interface PresetDates {
  keyFormat: ImportDateFormat;
  readFormats: readonly ImportDateFormat[];
}

export interface DateParts {
  day: string;
  month: string;
  year: string;
}

const mappedHeader = z.string().min(1).max(200).optional();

export const columnMappingSchema = z.object({
  source: z.string().max(64).optional(),
  columns: z.object({
    date: mappedHeader,
    vehicle: mappedHeader,
    category: mappedHeader,
    amount: mappedHeader,
    mileage: mappedHeader,
    volume: mappedHeader,
    fuelType: mappedHeader,
    description: mappedHeader,
    tags: mappedHeader,
    missedFillup: mappedHeader,
  }),
  targetVehicle: z.string().max(200).optional(),
  dateFormat: z.enum(['iso', 'mdy', 'dmy', 'epoch']),
  dateFormatPicked: z.boolean().optional(),
  distanceUnit: z.enum(DistanceUnit).optional(),
  volumeUnit: z.enum(VolumeUnit).optional(),
  categoryMap: z.record(z.string().max(200), z.enum(EXPENSE_CATEGORIES)).optional(),
  defaultCategory: z.enum(EXPENSE_CATEGORIES).optional(),
});

export interface TargetUnits {
  distanceUnit?: DistanceUnit;
  volumeUnit?: VolumeUnit;
}

interface ApplyMappingResult {
  csv: string;
  unmappedCategories: string[];
  rowErrors: Map<number, string>;
  wallClockRows: Map<number, number>;
}

export type TargetUnitsResolver = (vehicle: string) => TargetUnits;

export class CsvMappingError extends Error {}

const NATIVE_HEADER: NativeField[] = [
  'date',
  'vehicle',
  'category',
  'amount',
  'mileage',
  'volume',
  'fuelType',
  'description',
  'tags',
  'missedFillup',
];

type DecimalSeparator = '.' | ',';

type NumberShape =
  | { kind: 'plain' }
  | { kind: 'decimal'; sep: DecimalSeparator }
  | { kind: 'grouped'; sep: DecimalSeparator }
  | { kind: 'ambiguous'; sep: DecimalSeparator }
  | { kind: 'invalid' };

const SPACE_GROUPED = /^-?\d{1,3}(?:[ \u00a0\u202f']\d{3})+(?:[.,]\d+)?$/;
const MIXED = /^-?\d{1,3}([.,])\d{3}(?:\1\d{3})*([.,])\d+$/;
const MULTI_GROUPED = /^-?\d{1,3}([.,])\d{3}(?:\1\d{3})+$/;
const SINGLE_THOUSANDS = /^-?[1-9]\d{0,2}([.,])\d{3}$/;
const SINGLE_DECIMAL = /^-?\d*([.,])\d+$/;

const otherSeparator = (sep: DecimalSeparator): DecimalSeparator => (sep === '.' ? ',' : '.');

function stripSpaceGrouping(raw: string): string {
  const s = raw.trim();
  return SPACE_GROUPED.test(s) ? s.replace(/[ \u00a0\u202f']/g, '') : s;
}

function shapeOf(s: string): NumberShape {
  if (/^-?\d+$/.test(s)) return { kind: 'plain' };
  const multi = MULTI_GROUPED.exec(s);
  if (multi) return { kind: 'grouped', sep: multi[1] as DecimalSeparator };
  const mixed = MIXED.exec(s);
  if (mixed) {
    return mixed[1] === mixed[2]
      ? { kind: 'invalid' }
      : { kind: 'decimal', sep: mixed[2] as DecimalSeparator };
  }
  const thousands = SINGLE_THOUSANDS.exec(s);
  if (thousands) return { kind: 'ambiguous', sep: thousands[1] as DecimalSeparator };
  const decimal = SINGLE_DECIMAL.exec(s);
  if (decimal) return { kind: 'decimal', sep: decimal[1] as DecimalSeparator };
  return { kind: 'invalid' };
}

function decimalEvidence(raw: string): DecimalSeparator | undefined {
  const shape = shapeOf(stripSpaceGrouping(raw));
  if (shape.kind === 'decimal') return shape.sep;
  if (shape.kind === 'grouped') return otherSeparator(shape.sep);
  return undefined;
}

export function inferDecimalSeparator(values: string[]): DecimalSeparator | undefined {
  const seen = new Set<DecimalSeparator>();
  for (const v of values) {
    const sep = decimalEvidence(v);
    if (sep) seen.add(sep);
  }
  return seen.size === 1 ? [...seen][0] : undefined;
}

function ambiguousSeparator(raw: string): DecimalSeparator | undefined {
  const shape = shapeOf(stripSpaceGrouping(raw));
  return shape.kind === 'ambiguous' ? shape.sep : undefined;
}

export function normalizeDecimal(raw: string, decimal: DecimalSeparator = '.'): string {
  const s = stripSpaceGrouping(raw);
  const shape = shapeOf(s);
  if (shape.kind === 'plain' || shape.kind === 'invalid') return s;
  const decimalSep =
    shape.kind === 'decimal'
      ? shape.sep
      : shape.kind === 'grouped'
        ? otherSeparator(shape.sep)
        : decimal;
  return s.split(otherSeparator(decimalSep)).join('').replace(decimalSep, '.');
}

function epochToIso(n: number): string | null {
  if (!Number.isFinite(n)) return null;
  const ms = Math.abs(n) >= 1e12 ? n : n * 1000;
  const dt = new Date(ms);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}t.*(?:z|[+-]\d{2}:?\d{2})$/i;

function readIsoInstant(s: string): string | null {
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

const ZONE_SUFFIXED = /^\d{4}-\d{1,2}-\d{1,2}[t ].*(?:z|[+-][\d:]*)$/i;

const ZONED_ISO =
  /^(\d{4})-(\d{1,2})-(\d{1,2})[t ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(?:z|([+-])(\d{2})(?::?(\d{2}))?)$/i;

function readZonedIso(s: string): string | null {
  const match = ZONED_ISO.exec(s);
  if (!match) return null;
  const [, y, mo, d, hh, mm, ss, fraction, sign, offsetHh, offsetMm] = match;
  const [year, month, day] = [Number(y), Number(mo), Number(d)];
  const [hour, minute, second] = [Number(hh), Number(mm), Number(ss ?? 0)];
  const [zoneHour, zoneMinute] = [Number(offsetHh ?? 0), Number(offsetMm ?? 0)];
  if (!buildCalendarDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59 || zoneHour > 23 || zoneMinute > 59) return null;
  const ms = Number((fraction ?? '').slice(0, 3).padEnd(3, '0'));
  const offsetMs = (sign === '-' ? -1 : 1) * (zoneHour * 60 + zoneMinute) * 60_000;
  const instant = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs;
  const dt = new Date(instant);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

interface ForeignDateParts {
  year: number;
  month: number;
  day: number;
  time: [number, number, number] | undefined;
}

function isAbsoluteForeignDate(s: string, format: ImportDateFormat): boolean {
  return format === 'epoch' || (format === 'iso' && ISO_WITH_OFFSET.test(s));
}

function foreignDateParts(s: string, format: ImportDateFormat): ForeignDateParts | null {
  const [datePart = '', ...timeParts] = s.split(/[ t]/i);
  const timePart = timeParts.join(' ').trim();
  const nums = datePart.split(/[/.-]/).map(Number);
  if (nums.length < 3 || nums.some((n) => !Number.isInteger(n))) return null;

  let year: number;
  let month: number;
  let day: number;
  if (format === 'mdy') [month, day, year] = nums;
  else if (format === 'dmy') [day, month, year] = nums;
  else [year, month, day] = nums;
  if (year < 100) year += 2000;

  const time = clockTime(timePart);
  return time === null ? null : { year, month, day, time };
}

export function foreignWallClockMs(raw: string, format: ImportDateFormat): number | undefined {
  const s = raw.trim();
  if (!s || isAbsoluteForeignDate(s, format)) return undefined;
  const parts = foreignDateParts(s, format);
  if (!parts) return undefined;
  const [hh, mm, ss] = parts.time ?? [12, 0, 0];
  return Date.UTC(parts.year, parts.month - 1, parts.day, hh, mm, ss);
}

export function readForeignDate(
  raw: string,
  format: ImportDateFormat,
  timeZone?: string
): string | null {
  const s = raw.trim();
  if (!s) return null;

  if (format === 'epoch') return epochToIso(Number(s));

  if (isAbsoluteForeignDate(s, format)) return readIsoInstant(s);

  const parts = foreignDateParts(s, format);
  if (!parts) return null;

  // new Date("YYYY-MM-DD") would shift the day; buildImportDate keeps the calendar day.
  const dt = buildImportDate(parts.year, parts.month, parts.day, timeZone, parts.time);
  return dt ? dt.toISOString() : null;
}

export function normalizeForeignDate(
  raw: string,
  format: ImportDateFormat,
  timeZone?: string
): string {
  return readForeignDate(raw, format, timeZone) ?? raw.trim();
}

interface MappedDate {
  date: string;
  wallMs: number | undefined;
}

export function readPresetDate(
  raw: string,
  format: ImportDateFormat,
  timeZone?: string
): MappedDate | null {
  const s = raw.trim();
  if (format === 'iso' && ZONE_SUFFIXED.test(s)) {
    const instant = readZonedIso(s);
    return instant ? { date: instant, wallMs: undefined } : null;
  }
  const date = readForeignDate(s, format, timeZone);
  return date ? { date, wallMs: foreignWallClockMs(s, format) } : null;
}

function mapPresetDate(raw: string, dates: PresetDates, timeZone: string | undefined): MappedDate {
  const asWritten = raw.trim();
  if (readsAsImportDate(asWritten)) {
    return { date: asWritten, wallMs: foreignWallClockMs(asWritten, dates.keyFormat) };
  }
  for (const format of dates.readFormats) {
    const read = readPresetDate(asWritten, format, timeZone);
    if (read) return read;
  }
  return { date: asWritten, wallMs: undefined };
}

function mapDate(
  raw: string,
  format: ImportDateFormat,
  presetDates: PresetDates | undefined,
  timeZone: string | undefined
): MappedDate {
  if (presetDates) return mapPresetDate(raw, presetDates, timeZone);
  return {
    date: normalizeForeignDate(raw, format, timeZone),
    wallMs: foreignWallClockMs(raw, format),
  };
}

function clockTime(timePart: string): [number, number, number] | null | undefined {
  if (!timePart) return undefined;
  if (/\d\s*[ap]\.?m\.?\s+\S/i.test(timePart)) return null;
  const meridiem = /\s*([ap])\.?m\.?$/i.exec(timePart);
  const clock = meridiem ? timePart.slice(0, meridiem.index) : timePart;
  const [hh = 0, mm = 0, ss = 0] = clock.split(':').map((t) => Number.parseInt(t, 10) || 0);
  const pm = meridiem?.[1]?.toLowerCase() === 'p';
  if (meridiem && (hh > 12 || (hh === 0 && pm))) return null;
  const hour = meridiem ? (hh % 12) + (pm ? 12 : 0) : hh;
  return hour <= 23 && mm <= 59 && ss <= 59 ? [hour, mm, ss] : null;
}

function mapCategory(
  raw: string,
  categoryMap: Record<string, ExpenseCategory> | undefined,
  defaultCategory: ExpenseCategory | undefined
): { value: string; unmapped?: string } {
  const word = raw.trim();
  if (!word) return { value: defaultCategory ?? '' };
  const lc = word.toLowerCase();
  if ((EXPENSE_CATEGORIES as readonly string[]).includes(lc)) return { value: lc };
  const mapped = categoryMap?.[lc] ?? categoryMap?.[word];
  if (mapped) return { value: mapped };
  return { value: 'misc', unmapped: word };
}

export function mapVolume(
  raw: string,
  from: VolumeUnit | null | undefined,
  to: VolumeUnit | undefined,
  decimal: DecimalSeparator = '.'
): string {
  const s = normalizeDecimal(raw, decimal);
  if (!s) return '';
  const n = Number(s);
  if (!Number.isFinite(n)) return raw;
  if (!from || !to) return String(n);
  return String(Number(convertVolume(n, from, to).toFixed(3)));
}

function withoutZeroVolume(category: string, volume: string): string {
  return category !== 'fuel' && volume !== '' && Number(volume) === 0 ? '' : volume;
}

export function mapMileage(
  raw: string,
  from: DistanceUnit | null | undefined,
  to: DistanceUnit | undefined,
  decimal: DecimalSeparator = '.'
): string {
  const s = normalizeDecimal(raw, decimal);
  if (!s) return '';
  const n = Number(s);
  if (!Number.isFinite(n)) return raw;
  const dist = from && to ? convertDistance(n, from, to) : n;
  return String(Math.round(dist));
}

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function stringifyNative(rows: Record<NativeField, string>[]): string {
  const lines = [NATIVE_HEADER.join(',')];
  for (const row of rows) {
    lines.push(NATIVE_HEADER.map((h) => csvCell(row[h] ?? '')).join(','));
  }
  return lines.join('\n');
}

const NUMERIC_FIELDS = [
  { field: 'amount', label: 'Amount' },
  { field: 'mileage', label: 'Odometer' },
  { field: 'volume', label: 'Volume' },
] as const satisfies { field: NativeField; label: string }[];

type NumericField = (typeof NUMERIC_FIELDS)[number]['field'];

interface ColumnDecimal {
  decimal: DecimalSeparator | undefined;
  borrowed: boolean;
}

function columnDecimals(
  records: Record<string, string>[],
  read: (rec: Record<string, string>, field: NativeField) => string
): Record<NumericField, ColumnDecimal> {
  const values = (field: NumericField) => records.map((rec) => read(rec, field));
  const fileDecimal = inferDecimalSeparator(NUMERIC_FIELDS.flatMap(({ field }) => values(field)));
  const decimals = {} as Record<NumericField, ColumnDecimal>;
  for (const { field } of NUMERIC_FIELDS) {
    const hasOwnEvidence = values(field).some((v) => decimalEvidence(v));
    decimals[field] = hasOwnEvidence
      ? { decimal: inferDecimalSeparator(values(field)), borrowed: false }
      : { decimal: fileDecimal, borrowed: true };
  }
  return decimals;
}

function isUnresolved(raw: string, { decimal, borrowed }: ColumnDecimal): boolean {
  const sep = ambiguousSeparator(raw);
  if (!sep) return false;
  return !decimal || (borrowed && sep === decimal);
}

function ambiguityMessage(label: string, raw: string): string {
  const s = stripSpaceGrouping(raw);
  const readings = (['.', ','] as const).map((sep) => Number(normalizeDecimal(s, sep)));
  return `${label} "${s}" could mean ${readings.join(' or ')}. Write it without the thousands separator, or with decimals, so it reads one way.`;
}

function taskNames(rec: Record<string, string>, column: string | undefined): string {
  return column ? (rec[column] ?? '').trim() : '';
}

function rowDescription(notes: string, task: string): string {
  return task && notes ? `${task}: ${notes}` : notes || task;
}

export function applyMapping(
  foreignCsv: string,
  mapping: ColumnMapping,
  targetUnitsFor: TargetUnitsResolver = () => ({}),
  timeZone?: string
): ApplyMappingResult {
  let records: Record<string, string>[];
  try {
    const [header = [], ...body] = parse(foreignCsv, {
      bom: true,
      delimiter: csvDelimiter(foreignCsv),
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
    }) as string[][];
    records = body.map((row) => {
      const cells =
        mapping.joinTrailingCells && row.length > header.length
          ? [...row.slice(0, header.length - 1), row.slice(header.length - 1).join(', ')]
          : row;
      return Object.fromEntries(
        header.flatMap((name, i) => (i < cells.length ? [[name, cells[i] ?? '']] : []))
      );
    });
  } catch (err) {
    throw new CsvMappingError(
      `Could not parse the file: ${err instanceof Error ? err.message : 'unknown error'}`
    );
  }

  const cols = mapping.columns;
  const read = (rec: Record<string, string>, field: NativeField): string => {
    const header = cols[field];
    return header ? (rec[header] ?? '') : '';
  };

  const parts = mapping.dateParts;
  const readDate = (rec: Record<string, string>): string => {
    if (!parts) return read(rec, 'date');
    const [day, month, year] = [parts.day, parts.month, parts.year].map((h) =>
      (rec[h] ?? '').trim()
    );
    return day && month && year ? `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` : '';
  };

  const idColumn = cols.vehicle ? undefined : mapping.sourceVehicleColumn;
  const fileVehicle = (rec: Record<string, string>) =>
    idColumn ? (rec[idColumn] ?? '').trim() : '';
  const perRowVehicle =
    new Set(records.map((rec) => fileVehicle(rec).toLowerCase()).filter(Boolean)).size > 1;
  const vehicleOf = (rec: Record<string, string>): string => {
    if (cols.vehicle) return read(rec, 'vehicle');
    return perRowVehicle ? fileVehicle(rec) : (mapping.targetVehicle ?? '');
  };

  const decimals = columnDecimals(records, read);
  const unmapped = new Set<string>();
  const rowErrors = new Map<number, string>();
  const wallClockRows = new Map<number, number>();
  const dateFormat = parts ? 'iso' : mapping.dateFormat;
  const presetDates = parts ? undefined : mapping.presetDates;
  const outRows = records.map((rec, i) => {
    const date = mapDate(readDate(rec), dateFormat, presetDates, timeZone);
    if (date.wallMs !== undefined) wallClockRows.set(i, date.wallMs);
    const category = mapCategory(
      read(rec, 'category'),
      mapping.categoryMap,
      mapping.defaultCategory
    );
    if (category.unmapped) unmapped.add(category.unmapped);
    const ambiguities = NUMERIC_FIELDS.filter(({ field }) =>
      isUnresolved(read(rec, field), decimals[field])
    ).map(({ field, label }) => ambiguityMessage(label, read(rec, field)));
    if (ambiguities.length > 0) rowErrors.set(i, ambiguities.join(' '));
    const vehicle = vehicleOf(rec);
    const target = targetUnitsFor(vehicle);
    return {
      date: date.date,
      vehicle,
      category: category.value,
      amount: normalizeDecimal(read(rec, 'amount'), decimals.amount.decimal),
      mileage: mapMileage(
        read(rec, 'mileage'),
        mapping.distanceUnit,
        target.distanceUnit,
        decimals.mileage.decimal
      ),
      volume: withoutZeroVolume(
        category.value,
        mapVolume(
          read(rec, 'volume'),
          mapping.volumeUnit,
          target.volumeUnit,
          decimals.volume.decimal
        )
      ),
      fuelType: read(rec, 'fuelType'),
      description: rowDescription(
        read(rec, 'description'),
        category.value === 'fuel' ? '' : taskNames(rec, mapping.nonFuelDescription)
      ),
      tags: read(rec, 'tags'),
      missedFillup: read(rec, 'missedFillup'),
    } satisfies Record<NativeField, string>;
  });

  return {
    csv: stringifyNative(outRows),
    unmappedCategories: [...unmapped].sort(),
    rowErrors,
    wallClockRows,
  };
}
