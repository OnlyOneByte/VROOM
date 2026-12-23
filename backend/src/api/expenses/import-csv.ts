import { createHash } from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { CONFIG } from '../../config';
import {
  CHARGER_TYPES,
  type ChargerType,
  EXPENSE_CATEGORIES,
  isElectricFuelType,
} from '../../db/types';
import {
  codedMessage,
  codeForText,
  type MessageCode,
  type MessageValues,
} from '../../utils/coded-messages';
import { csvDelimiter } from '../../utils/csv-delimiter';
import { denormalizeCsvCell } from '../../utils/csv-safety';
import { fitsParsedUnits, PARSED_SCALE, toParsedUnits } from '../../utils/money';
import { isValidTimeZone, zoneOffsetMs } from '../../utils/time-zone';
import {
  DATE_OUT_OF_RANGE_MESSAGE,
  dateInput,
  isDateInputYear,
  MAX_ODOMETER_READING,
  ODOMETER_TOO_HIGH_MESSAGE,
  VOLUME_TOO_HIGH_MESSAGE,
} from '../../utils/validation';
import { ARCHIVED_CAR_MESSAGE } from '../../utils/vehicle-access';
import { buildCalendarDate, buildImportDate } from './local-date';
import { clearFuelFieldsIfNotFuel, MILEAGE_NOT_POSITIVE_MESSAGE } from './validation';

export interface ImportVehicle {
  id: string;
  make: string;
  model: string;
  year: number;
  nickname?: string | null;
  archivedAt?: Date | null;
}

export interface ImportableExpense {
  vehicleId: string;
  category: (typeof EXPENSE_CATEGORIES)[number];
  expenseAmount: number;
  date: Date;
  mileage: number | null;
  volume: number | null;
  fuelType: string | null;
  chargerType: ChargerType | null;
  description: string | null;
  location: string | null;
  tags: string[];
  missedFillup: boolean;
  clientId: string;
}

export type ImportRowStatus = 'ready' | 'error';

export interface ImportRowResult {
  row: number;
  status: ImportRowStatus;
  expense?: ImportableExpense;
  legacyClientId?: string;
  aliasClientId?: string;
  message?: string;
  messageCode?: MessageCode;
  values?: MessageValues;
  raw?: { vehicle: string; category: string; amount: string; date: string };
}

export interface ImportPlan {
  rows: ImportRowResult[];
  readyCount: number;
  errorCount: number;
  fileCurrencies: string[];
}

export class CsvImportError extends Error {}

const EXP = CONFIG.validation.expense;
const CURRENCY_CODE = /^[A-Z]{3}$/;

type CellGetter = (key: string) => string;

function makeCellGetter(record: Record<string, string>): CellGetter {
  // Only the apostrophe the export adds to formula-like cells is stripped, so a genuine leading apostrophe survives.
  return (k: string) => denormalizeCsvCell((record[k] ?? '').trim());
}

function toNumber(raw: string, decimalComma: boolean): number {
  return Number(decimalComma && /^\d+,\d+$/.test(raw) ? raw.replace(',', '.') : raw);
}

interface RowError {
  error: string;
  messageCode?: MessageCode;
  values?: MessageValues;
}

function rowError(messageCode: MessageCode, values: MessageValues): RowError {
  const coded = codedMessage(messageCode, values);
  return { error: coded.message, messageCode, values };
}

function parseAmount(
  raw: string,
  decimalComma: boolean,
  scale: number
): { value: number } | RowError {
  const amount = toNumber(raw, decimalComma);
  if (!raw || !Number.isFinite(amount) || amount <= 0) {
    return { error: `Invalid amount "${raw}"` };
  }
  if (amount > EXP.maxAmount) {
    return rowError('AMOUNT_TOO_HIGH', { field: 'Amount', max: EXP.maxAmount });
  }
  if (!fitsParsedUnits(amount) || (toParsedUnits(amount) * scale) % PARSED_SCALE !== 0) {
    return rowError('AMOUNT_TOO_PRECISE', { amount: raw, decimals: Math.log10(scale) });
  }
  return { value: (toParsedUnits(amount) * scale) / PARSED_SCALE };
}

function parseMileage(
  raw: string,
  category: (typeof EXPENSE_CATEGORIES)[number],
  decimalComma = false
): { value: number | null } | { error: string } {
  if (!raw) return { value: null };
  const m = toNumber(raw, decimalComma);
  if (!Number.isInteger(m) || m < 0) return { error: `Invalid mileage "${raw}"` };
  if (m === 0)
    return category === 'fuel' ? { error: MILEAGE_NOT_POSITIVE_MESSAGE } : { value: null };
  if (m > MAX_ODOMETER_READING) return { error: ODOMETER_TOO_HIGH_MESSAGE };
  return { value: m };
}

function parseVolume(
  raw: string,
  decimalComma = false
): { value: number | null } | { error: string } {
  if (!raw) return { value: null };
  const v = toNumber(raw, decimalComma);
  if (!Number.isFinite(v) || v <= 0) return { error: `Invalid volume "${raw}"` };
  if (v > EXP.maxVolume) return { error: VOLUME_TOO_HIGH_MESSAGE };
  return { value: v };
}

function parseCategory(
  raw: string
): { value: (typeof EXPENSE_CATEGORIES)[number] } | { error: string } {
  const category = raw.toLowerCase();
  if (!EXPENSE_CATEGORIES.includes(category as (typeof EXPENSE_CATEGORIES)[number])) {
    return { error: `Unknown category "${raw}"` };
  }
  return { value: category as (typeof EXPENSE_CATEGORIES)[number] };
}

const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

function clockTime(
  hh: string,
  mm: string | undefined,
  ss: string | undefined
): [number, number, number] | null {
  const time: [number, number, number] = [Number(hh), Number(mm ?? 0), Number(ss ?? 0)];
  return time[0] <= 23 && time[1] <= 59 && time[2] <= 59 ? time : null;
}

function parseDate(
  raw: string,
  timeZone?: string
): { value: Date; wallMs?: number } | { error: string } {
  const invalid = { error: `Invalid date "${raw}". Use YYYY-MM-DD` };
  const match = ISO_DATE_TIME.exec(raw.trim());
  if (!match) return invalid;
  const [, y, mo, d, hh, mm, ss, offset] = match;
  const [year, month, day] = [Number(y), Number(mo), Number(d)];
  if (!isDateInputYear(year)) return { error: DATE_OUT_OF_RANGE_MESSAGE };
  if (!buildCalendarDate(year, month, day)) return invalid;
  const time = hh === undefined ? undefined : clockTime(hh, mm, ss);
  if (time === null) return invalid;
  // new Date("YYYY-MM-DD") parses as UTC and would shift the day west of UTC.
  if (!offset) {
    const date = buildImportDate(year, month, day, timeZone, time);
    const wallMs = Date.UTC(year, month - 1, day, ...(time ?? [12, 0, 0]));
    return date ? { value: date, wallMs } : invalid;
  }
  const parsed = dateInput.safeParse(raw);
  if (parsed.success) return { value: parsed.data };
  return parsed.error.issues[0]?.message === DATE_OUT_OF_RANGE_MESSAGE
    ? { error: DATE_OUT_OF_RANGE_MESSAGE }
    : invalid;
}

export function readsAsImportDate(raw: string): boolean {
  return !('error' in parseDate(raw));
}

function parseBoundedString(
  raw: string,
  maxLength: number,
  label: string
): { value: string | null } | { error: string } {
  const value = raw || null;
  if (value && value.length > maxLength) {
    return { error: `${label} exceeds ${maxLength} characters` };
  }
  return { value };
}

function parseTags(raw: string): { value: string[] } | { error: string } {
  const tags = raw
    ? raw
        .split(/[;,]/)
        .map((t) => t.trim())
        .filter(Boolean)
    : [];
  if (tags.length > EXP.maxTags) return { error: `More than ${EXP.maxTags} tags` };
  for (const t of tags) {
    if (t.length > EXP.tagMaxLength)
      return { error: `Tag "${t}" exceeds ${EXP.tagMaxLength} chars` };
  }
  return { value: tags };
}

export function vehicleNameKey(name: string): string {
  return name.trim().toLowerCase();
}

function resolveImportVehicleId(
  vehicleName: string,
  vehicleByName: Map<string, string | null>
): { vehicleId: string } | { error: string } {
  if (!vehicleName) return { error: 'Missing vehicle' };
  const match = vehicleByName.get(vehicleNameKey(vehicleName));
  if (match === null) {
    return {
      error: `"${vehicleName}" matches more than one vehicle in your garage; give them distinct nicknames and use those`,
    };
  }
  if (!match) return { error: `No vehicle named "${vehicleName}" in your garage` };
  return { vehicleId: match };
}

function parseChargerType(cell: string): { value: ChargerType | null } | { error: string } {
  const value = cell.trim().toLowerCase();
  if (!value) return { value: null };
  return (CHARGER_TYPES as readonly string[]).includes(value)
    ? { value: value as ChargerType }
    : { error: `Charger type must be one of ${CHARGER_TYPES.join(', ')}, or empty` };
}

function parseFuelCells(
  get: (column: string) => string
): { fuelType: string | null; chargerType: ChargerType | null } | { error: string } {
  const fuelType = parseBoundedString(get('fuelType'), EXP.fuelTypeMaxLength, 'Fuel type');
  if ('error' in fuelType) return fuelType;
  const chargerType = parseChargerType(get('chargerType'));
  if ('error' in chargerType) return chargerType;
  return { fuelType: fuelType.value, chargerType: chargerType.value };
}

function parseRow(
  record: Record<string, string>,
  vehicleByName: Map<string, string | null>,
  scale: number,
  timeZone?: string,
  decimalComma = false
): ParsedRow | RowError {
  const get = makeCellGetter(record);

  const vehicleResult = resolveImportVehicleId(get('vehicle'), vehicleByName);
  if ('error' in vehicleResult) return vehicleResult;
  const { vehicleId } = vehicleResult;

  const categoryResult = parseCategory(get('category'));
  if ('error' in categoryResult) return categoryResult;
  const amountResult = parseAmount(get('amount'), decimalComma, scale);
  if ('error' in amountResult) return amountResult;
  const dateResult = parseDate(get('date'), timeZone);
  if ('error' in dateResult) return dateResult;
  const mileageResult = parseMileage(get('mileage'), categoryResult.value, decimalComma);
  if ('error' in mileageResult) return mileageResult;
  const volumeResult = parseVolume(get('volume'), decimalComma);
  if ('error' in volumeResult) return volumeResult;
  const fuelCells = parseFuelCells(get);
  if ('error' in fuelCells) return fuelCells;
  const descriptionResult = parseBoundedString(
    get('description'),
    EXP.descriptionMaxLength,
    'Description'
  );
  if ('error' in descriptionResult) return descriptionResult;
  const locationResult = parseBoundedString(get('location'), EXP.locationMaxLength, 'Location');
  if ('error' in locationResult) return locationResult;
  const tagsResult = parseTags(get('tags'));
  if ('error' in tagsResult) return tagsResult;

  const category = categoryResult.value;
  const mileage = mileageResult.value;
  const volume = volumeResult.value;
  const { fuelType, chargerType } = fuelCells;
  const missedFillup = /^(true|1|yes)$/i.test(get('missedFillup'));

  if (category === 'fuel' && (!volume || mileage === null)) {
    return {
      error: isElectricFuelType(fuelType)
        ? 'Charging rows require charge amount (kWh) and mileage'
        : 'Fuel rows require fuel amount and mileage',
    };
  }

  return {
    expense: clearFuelFieldsIfNotFuel({
      vehicleId,
      category,
      expenseAmount: amountResult.value,
      date: dateResult.value,
      mileage,
      volume,
      fuelType,
      chargerType,
      description: descriptionResult.value,
      location: locationResult.value,
      tags: tagsResult.value,
      missedFillup,
      clientId: '',
    }),
    wallMs: dateResult.wallMs,
  };
}

export function deriveImportClientId(
  expense: ImportableExpense,
  occurrence: number,
  dateKey: string | number = expense.date.getTime()
): string {
  const content = [
    expense.vehicleId,
    expense.category,
    expense.expenseAmount,
    dateKey,
    expense.mileage ?? '',
    expense.volume ?? '',
    expense.fuelType ?? '',
    expense.description ?? '',
    expense.location ?? '',
    expense.tags.join('\x01'),
    expense.missedFillup ? '1' : '0',
    occurrence,
  ].join('\x00');
  return `csv:${createHash('sha256').update(content).digest('hex').slice(0, 32)}`;
}

function keyWithOccurrence(
  occurrences: Map<string, number>,
  expense: ImportableExpense,
  dateKey: string | undefined
): string {
  const baseKey = deriveImportClientId(expense, 0, dateKey);
  const occurrence = occurrences.get(baseKey) ?? 0;
  occurrences.set(baseKey, occurrence + 1);
  return deriveImportClientId(expense, occurrence, dateKey);
}

interface KeyCounters {
  primary: Map<string, number>;
  legacy: Map<string, number>;
  alias: Map<string, number>;
}

const KEY_AMOUNT_SCALE = 100;

function importKeys(
  stored: ImportableExpense,
  scale: number,
  wallMs: number | undefined,
  timeZone: string | undefined,
  counters: KeyCounters
): { clientId: string; extra: { legacyClientId?: string; aliasClientId?: string } } {
  const expense = { ...stored, expenseAmount: (stored.expenseAmount * KEY_AMOUNT_SCALE) / scale };
  const legacyClientId = keyWithOccurrence(counters.legacy, expense, undefined);
  if (wallMs !== undefined) {
    const clientId = keyWithOccurrence(counters.primary, expense, `wall:${wallMs}`);
    return { clientId, extra: { legacyClientId } };
  }
  const clientId = keyWithOccurrence(counters.primary, expense, undefined);
  const instant = expense.date.getTime();
  const zoneWall = `wall:${instant + zoneOffsetMs(instant, timeZone ?? 'UTC')}`;
  const aliasClientId = keyWithOccurrence(counters.alias, expense, zoneWall);
  const legacy = clientId === legacyClientId ? {} : { legacyClientId };
  return { clientId, extra: { ...legacy, aliasClientId } };
}

interface ParsedRow {
  expense: ImportableExpense;
  wallMs?: number;
}

export const importCsvSchema = z.object({
  csv: z.string().min(1, 'CSV content is required').max(5_000_000, 'CSV file is too large'),
  dryRun: z.boolean().optional().default(false),
  timeZone: z.string().max(64).refine(isValidTimeZone, 'Unknown time zone').optional(),
});

function refuseArchived(
  parsed: ParsedRow | RowError,
  archived: ReadonlySet<string>
): ParsedRow | RowError {
  return 'expense' in parsed && archived.has(parsed.expense.vehicleId)
    ? { error: ARCHIVED_CAR_MESSAGE }
    : parsed;
}

export function buildImportPlan(
  csv: string,
  vehicles: ImportVehicle[],
  rowErrors: ReadonlyMap<number, string> = new Map(),
  timeZone?: string,
  scale = 100,
  wallClockRows?: ReadonlyMap<number, number>
): ImportPlan {
  let records: Record<string, string>[];
  const delimiter = csvDelimiter(csv);
  try {
    records = parse(csv, {
      bom: true,
      delimiter,
      columns: true,
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
    });
  } catch (err) {
    throw new CsvImportError(
      `Could not parse CSV: ${err instanceof Error ? err.message : 'unknown error'}`
    );
  }

  if (records.length === 0) {
    throw new CsvImportError('The CSV has a header but no data rows');
  }
  if (records.length > EXP.maxImportRows) {
    throw new CsvImportError(
      `Too many rows (${records.length}); the maximum is ${EXP.maxImportRows} per import`
    );
  }

  const decimalComma = delimiter === ';';

  const vehicleByName = new Map<string, string | null>();
  const register = (name: string, id: string) => {
    const key = vehicleNameKey(name);
    vehicleByName.set(key, vehicleByName.has(key) ? null : id);
  };
  for (const v of vehicles) {
    if (v.nickname) register(v.nickname, v.id);
    register(`${v.year} ${v.make} ${v.model}`, v.id);
  }
  for (const v of vehicles) vehicleByName.set(vehicleNameKey(v.id), v.id);
  const archived = new Set(vehicles.filter((v) => v.archivedAt != null).map((v) => v.id));

  const counters: KeyCounters = { primary: new Map(), legacy: new Map(), alias: new Map() };

  const rows: ImportRowResult[] = records.map((record, i) => {
    const raw = {
      vehicle: denormalizeCsvCell((record.vehicle ?? '').trim()),
      category: denormalizeCsvCell((record.category ?? '').trim()),
      amount: denormalizeCsvCell((record.amount ?? '').trim()),
      date: denormalizeCsvCell((record.date ?? '').trim()),
    };
    const preError = rowErrors.get(i);
    const result: ParsedRow | RowError = preError
      ? { error: preError }
      : refuseArchived(parseRow(record, vehicleByName, scale, timeZone, decimalComma), archived);
    const rowNum = i + 2;
    if ('error' in result) {
      const coded = result.messageCode
        ? { messageCode: result.messageCode, values: result.values ?? {} }
        : codeForText(result.error);
      return { row: rowNum, status: 'error' as const, message: result.error, ...coded, raw };
    }
    const wallMs = wallClockRows ? wallClockRows.get(i) : result.wallMs;
    const keys = importKeys(result.expense, scale, wallMs, timeZone, counters);
    result.expense.clientId = keys.clientId;
    return {
      row: rowNum,
      status: 'ready' as const,
      expense: result.expense,
      raw,
      ...keys.extra,
    };
  });

  const fileCurrencies = [
    ...new Set(
      records.map((record) => denormalizeCsvCell((record.currency ?? '').trim()).toUpperCase())
    ),
  ].filter((code) => CURRENCY_CODE.test(code));

  const readyCount = rows.filter((r) => r.status === 'ready').length;
  return { rows, readyCount, errorCount: rows.length - readyCount, fileCurrencies };
}

export function currencyMismatchWarning(
  fileCurrencies: string[],
  accountCurrency: string
): string | undefined {
  const foreign = fileCurrencies.filter((currency) => currency !== accountCurrency.toUpperCase());
  if (foreign.length === 0) return undefined;
  return `This file is in ${foreign.join(', ')}; amounts will be imported as ${accountCurrency} without conversion.`;
}

export function summarizeImportPlan(plan: ImportPlan, accountCurrency: string) {
  const currencyWarning = currencyMismatchWarning(plan.fileCurrencies, accountCurrency);
  return {
    readyCount: plan.readyCount,
    errorCount: plan.errorCount,
    totalRows: plan.rows.length,
    ...(currencyWarning ? { currencyWarning } : {}),
    rows: plan.rows.map((r) => ({
      row: r.row,
      status: r.status,
      ...(r.message ? { message: r.message } : {}),
      ...(r.messageCode ? { messageCode: r.messageCode, values: r.values } : {}),
      ...(r.raw ? { raw: r.raw } : {}),
    })),
  };
}
