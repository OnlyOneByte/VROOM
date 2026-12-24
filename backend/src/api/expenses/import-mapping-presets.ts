import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import type { ExpenseCategory } from '../../db/types';
import { DistanceUnit, VolumeUnit } from '../../types';
import { csvDelimiter } from '../../utils/csv-delimiter';
import { alwaysAvailable, type ProviderDescriptor } from '../providers/descriptor';
import { fuelioFormat } from './fuelio-import';
import {
  acceptsForeignDate,
  applyMapping,
  type ColumnMapping,
  CSV_ACCEPT,
  type DateParts,
  type ImportDateFormat,
  type NativeField,
  type TargetUnitsResolver,
} from './import-mapping';
import {
  distanceUnitInLabel,
  readDistanceLabel,
  readVolumeLabel,
  type UnitLabel,
  type VolumeLabel,
  volumeUnitInLabel,
} from './import-unit-labels';

export const IMPORT_DETECT_SAMPLE_LENGTH = 8192;

export interface ImportFormatOptions {
  mapping: ColumnMapping;
  targetUnitsFor: TargetUnitsResolver;
  timeZone?: string;
  scale?: number;
}

export interface NativeCsvResult {
  csv: string;
  unmappedCategories: string[];
  rowErrors: Map<number, string>;
  wallClockRows: Map<number, number>;
  notices?: string[];
}

export type ImportChoiceField = 'dateFormat' | 'distanceUnit' | 'volumeUnit';

export interface ImportChoices {
  dateFormat?: ImportDateFormat;
  distanceUnit?: DistanceUnit;
  volumeUnit?: VolumeUnit;
  unresolved?: ImportChoiceField[];
}

export interface ImportFormat {
  id: string;
  label: string;
  accept: string[];
  vehicleColumn?: string;
  detect(sample: string): boolean;
  defaults?(sample: string): ImportChoices | undefined;
  toNativeCsv(text: string, opts: ImportFormatOptions): NativeCsvResult;
}

const SAMPLE_PARSE_ATTEMPTS = 20;

function parseSampleRows(sample: string): Record<string, string>[] {
  const delimiter = csvDelimiter(sample);
  let text = sample;
  for (let attempt = 0; attempt < SAMPLE_PARSE_ATTEMPTS; attempt++) {
    try {
      return parse(text, {
        bom: true,
        columns: true,
        delimiter,
        relax_column_count: true,
        relax_quotes: true,
        skip_empty_lines: true,
        trim: true,
      }) as Record<string, string>[];
    } catch {
      const cut = text.trimEnd().lastIndexOf('\n');
      if (cut <= 0) return [];
      text = text.slice(0, cut);
    }
  }
  return [];
}

type DateOrder = 'mdy' | 'dmy';

type DateOrderReader = (value: string) => { monthFirst: boolean; dayFirst: boolean };

function dateOrderIn(sample: string, column: string, read: DateOrderReader): DateOrder | null {
  const seen = new Set<DateOrder>();
  for (const row of parseSampleRows(sample)) {
    const { monthFirst, dayFirst } = read(row[column] ?? '');
    if (dayFirst && !monthFirst) seen.add('dmy');
    if (monthFirst && !dayFirst) seen.add('mdy');
  }
  return seen.size === 1 ? [...seen][0] : null;
}

const readsAsImported: DateOrderReader = (value) => ({
  monthFirst: acceptsForeignDate(value, 'mdy'),
  dayFirst: acceptsForeignDate(value, 'dmy'),
});

const EARLIER_DIALOG_DAY_MONTH_YEAR = /^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}\b/;

const readsAsEarlierDialog: DateOrderReader = (value) => {
  const match = EARLIER_DIALOG_DAY_MONTH_YEAR.exec(value);
  const first = Number(match?.[1]);
  const second = Number(match?.[2]);
  return { monthFirst: second > 12 && first <= 12, dayFirst: first > 12 && second <= 12 };
};

export function inferDateOrder(sample: string, column: string): DateOrder | null {
  return dateOrderIn(sample, column, readsAsImported);
}

export function earlierDialogDateOrder(sample: string, column: string): DateOrder | null {
  return dateOrderIn(sample, column, readsAsEarlierDialog);
}

interface MappingPreset {
  id: string;
  label: string;
  signature: string[];
  columns: Partial<Record<NativeField, string>>;
  dateFormat: ImportDateFormat;
  dateParts?: DateParts;
  joinTrailingCells?: boolean;
  nonFuelDescription?: string;
  sourceVehicleColumn?: string;
  distanceUnit?: DistanceUnit;
  volumeUnit?: VolumeUnit;
  categoryMap?: Record<string, ExpenseCategory>;
  defaultCategory?: ExpenseCategory;
}

export function normalizeHeader(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export const MAPPING_PRESETS: MappingPreset[] = [
  {
    id: 'fuelly',
    label: 'Fuelly',
    signature: ['odometer', 'fillamount'],
    columns: {
      date: 'Date',
      mileage: 'Odometer',
      volume: 'Fill Amount',
      amount: 'Price',
      fuelType: 'Fuel Type',
      description: 'Notes',
    },
    dateFormat: 'mdy',
    distanceUnit: DistanceUnit.MILES,
    volumeUnit: VolumeUnit.GALLONS_US,
    categoryMap: { gas: 'fuel', fuel: 'fuel', service: 'maintenance' },
    defaultCategory: 'fuel',
  },
  {
    id: 'drivvo',
    label: 'Drivvo',
    signature: ['totalprice', 'typeoffuel'],
    columns: {
      date: 'Date',
      mileage: 'Odometer',
      volume: 'Volume',
      amount: 'Total price',
      fuelType: 'Type of fuel',
      description: 'Observation',
    },
    dateFormat: 'dmy',
    distanceUnit: DistanceUnit.KILOMETERS,
    volumeUnit: VolumeUnit.LITERS,
    categoryMap: {
      gas: 'fuel',
      fuel: 'fuel',
      'full tank': 'fuel',
      service: 'maintenance',
      maintenance: 'maintenance',
    },
    defaultCategory: 'fuel',
  },
  {
    id: 'simply-auto',
    label: 'Simply Auto',
    signature: ['recordtype', 'missedfillup', 'totalcost'],
    columns: {
      mileage: 'Odometer',
      volume: 'Qty',
      amount: 'Total Cost',
      category: 'Record Type',
      description: 'Notes',
      missedFillup: 'Missed Fill Up',
    },
    dateFormat: 'iso',
    dateParts: { day: 'Day', month: 'Month', year: 'Year' },
    joinTrailingCells: true,
    nonFuelDescription: 'Record Desc',
    sourceVehicleColumn: 'Vehicle ID',
    categoryMap: { '0': 'fuel', '1': 'maintenance', '2': 'misc' },
    defaultCategory: 'fuel',
  },
];

export function detectSource(headers: string[]): MappingPreset | null {
  const normalized = headers.map(normalizeHeader);
  const matches = MAPPING_PRESETS.filter((preset) =>
    preset.signature.every((token) => normalized.some((h) => h.includes(token)))
  );
  if (matches.length === 0) return null;
  return matches.reduce((best, p) => (p.signature.length > best.signature.length ? p : best));
}

export function presetToMapping(preset: MappingPreset, targetVehicle?: string): ColumnMapping {
  return {
    source: preset.id,
    columns: preset.columns,
    targetVehicle,
    dateFormat: preset.dateFormat,
    ...(preset.dateParts && { dateParts: preset.dateParts }),
    ...(preset.joinTrailingCells && { joinTrailingCells: true }),
    ...(preset.nonFuelDescription && { nonFuelDescription: preset.nonFuelDescription }),
    ...(preset.sourceVehicleColumn && { sourceVehicleColumn: preset.sourceVehicleColumn }),
    distanceUnit: preset.distanceUnit,
    volumeUnit: preset.volumeUnit,
    categoryMap: preset.categoryMap,
    defaultCategory: preset.defaultCategory,
  };
}

export function sampleHeaders(sample: string): string[] {
  const line = sample.split(/\r?\n/).find((l) => l.trim() !== '');
  if (!line) return [];
  try {
    const rows = parse(line, {
      bom: true,
      delimiter: csvDelimiter(line),
      relax_quotes: true,
      trim: true,
    }) as string[][];
    return rows[0] ?? [];
  } catch {
    return [];
  }
}

const DATE_ORDERS: ImportDateFormat[] = ['mdy', 'dmy'];

const BRACKETED_LABEL = /^(.*?)\s*[([]([^()[\]]*)[)\]]\s*$/;

interface UnitColumn {
  read: (label: string) => UnitLabel<unknown>;
  other: (label: string) => UnitLabel<unknown>;
}

const UNIT_COLUMNS: Partial<Record<NativeField, UnitColumn>> = {
  mileage: { read: readDistanceLabel, other: readVolumeLabel },
  volume: { read: readVolumeLabel, other: readDistanceLabel },
};

const LOOSELY_MATCHED_FIELDS: readonly NativeField[] = ['mileage', 'volume'];

interface HeaderMatch {
  header: string;
  rank: number;
  label?: string;
}

interface FileColumns {
  columns: Partial<Record<NativeField, string>>;
  distance: DistanceUnit | null;
  volume: VolumeLabel | null;
}

function unitLabel(unit: UnitColumn, label: string, bracketed: boolean): string | undefined {
  if (unit.other(label).names) return undefined;
  return bracketed || unit.read(label).wholeLabel ? label : undefined;
}

function bracketedLabel(unit: UnitColumn, column: string, header: string): string | undefined {
  const labelled = BRACKETED_LABEL.exec(header);
  if (!labelled || normalizeHeader(labelled[1] ?? '') !== normalizeHeader(column)) return undefined;
  return unitLabel(unit, labelled[2] ?? '', true);
}

function unbracketedLabel(unit: UnitColumn, column: string, header: string): string | undefined {
  for (let at = 1; at < header.length; at++) {
    if (/[a-z0-9]/i.test(header[at] ?? '')) continue;
    if (normalizeHeader(header.slice(0, at)) !== normalizeHeader(column)) continue;
    const label = unitLabel(unit, header.slice(at), false);
    if (label !== undefined) return label;
  }
  return undefined;
}

function headerMatch(field: NativeField, column: string, header: string): HeaderMatch | undefined {
  if (header === column) return { header, rank: 0 };
  if (!LOOSELY_MATCHED_FIELDS.includes(field)) return undefined;
  if (normalizeHeader(header) === normalizeHeader(column)) return { header, rank: 1 };
  const unit = UNIT_COLUMNS[field];
  if (!unit) return undefined;
  const label = bracketedLabel(unit, column, header) ?? unbracketedLabel(unit, column, header);
  return label === undefined ? undefined : { header, rank: 2, label };
}

function fileHeaderFor(
  field: NativeField,
  column: string,
  headers: string[]
): HeaderMatch | undefined {
  let best: HeaderMatch | undefined;
  for (const header of headers) {
    const match = headerMatch(field, column, header);
    if (match && (!best || match.rank < best.rank)) best = match;
  }
  return best;
}

function readsUnitLabels(preset: MappingPreset): boolean {
  return Boolean(preset.distanceUnit || preset.volumeUnit);
}

function resolveFileColumns(preset: MappingPreset, headers: string[]): FileColumns {
  const file: FileColumns = { columns: { ...preset.columns }, distance: null, volume: null };
  if (!readsUnitLabels(preset)) return file;
  for (const [field, column] of Object.entries(preset.columns) as [NativeField, string][]) {
    const found = fileHeaderFor(field, column, headers);
    if (!found) continue;
    file.columns[field] = found.header;
    if (found.label === undefined) continue;
    if (field === 'mileage') file.distance = distanceUnitInLabel(found.label);
    if (field === 'volume') file.volume = volumeUnitInLabel(found.label);
  }
  return file;
}

function fileColumnsOf(preset: MappingPreset, text: string): FileColumns {
  return resolveFileColumns(preset, sampleHeaders(text.slice(0, IMPORT_DETECT_SAMPLE_LENGTH)));
}

function unresolvedChoices(
  preset: MappingPreset,
  file: FileColumns,
  dateOrder: ImportDateFormat | null,
  sample: string
): ImportChoiceField[] {
  const unresolved: ImportChoiceField[] = [];
  if (!settlesOnPresetOrder(preset, dateOrder, sample)) unresolved.push('dateFormat');
  if (preset.distanceUnit && file.distance !== preset.distanceUnit) unresolved.push('distanceUnit');
  const volumeSettled = file.volume?.sure && file.volume.unit === preset.volumeUnit;
  if (preset.volumeUnit && !volumeSettled) unresolved.push('volumeUnit');
  return unresolved;
}

function fileDateOrder(file: FileColumns, sample: string): ImportDateFormat | null {
  return inferDateOrder(sample, file.columns.date ?? '');
}

function settlesOnPresetOrder(
  preset: MappingPreset,
  dateOrder: ImportDateFormat | null,
  sample: string
): boolean {
  const earlier = earlierDialogDateOrder(sample, preset.columns.date ?? '') ?? preset.dateFormat;
  return dateOrder === preset.dateFormat && earlier === preset.dateFormat;
}

function presetDefaults(preset: MappingPreset, sample: string): ImportChoices | undefined {
  if (preset.dateParts || !preset.columns.date) return undefined;
  const file = fileColumnsOf(preset, sample);
  const dateOrder = fileDateOrder(file, sample);
  return {
    dateFormat: dateOrder ?? preset.dateFormat,
    distanceUnit: file.distance ?? preset.distanceUnit,
    volumeUnit: file.volume?.unit ?? preset.volumeUnit,
    unresolved: unresolvedChoices(preset, file, dateOrder, sample),
  };
}

export const DATE_ORDER_NOTICE =
  'Rows imported from this file before may have been read with the other date order, so they may be imported again.';

export const UNITS_NOTICE =
  'Rows imported from this file before may have been read in other units, so they may be imported again.';

export const DATE_ORDER_AND_UNITS_NOTICE =
  'Rows imported from this file before may have been read with the other date order and in other units, so they may be imported again.';

export const NEWLY_READ_COLUMN_NOTICE =
  'Rows imported from this file before were read without its odometer or volume column, so they may be imported again.';

function readsColumnsDevSkipped(preset: MappingPreset, file: FileColumns): boolean {
  return LOOSELY_MATCHED_FIELDS.some((field) => file.columns[field] !== preset.columns[field]);
}

function changesUnits(preset: MappingPreset, chosen: ColumnMapping): boolean {
  return chosen.distanceUnit !== preset.distanceUnit || chosen.volumeUnit !== preset.volumeUnit;
}

function reimportNotice(dateOrderOpen: boolean, unitsChanged: boolean): string | undefined {
  if (dateOrderOpen && unitsChanged) return DATE_ORDER_AND_UNITS_NOTICE;
  if (dateOrderOpen) return DATE_ORDER_NOTICE;
  return unitsChanged ? UNITS_NOTICE : undefined;
}

function fileNotices(
  preset: MappingPreset,
  file: FileColumns,
  text: string,
  chosen: ColumnMapping
): string[] {
  const notices: string[] = [];
  const reimport = reimportNotice(
    leavesDateOrderOpen(preset, file, text),
    changesUnits(preset, chosen)
  );
  if (reimport) notices.push(reimport);
  if (readsColumnsDevSkipped(preset, file)) notices.push(NEWLY_READ_COLUMN_NOTICE);
  return notices;
}

function leavesDateOrderOpen(preset: MappingPreset, file: FileColumns, text: string): boolean {
  if (preset.dateParts || !preset.columns.date) return false;
  const sample = text.slice(0, IMPORT_DETECT_SAMPLE_LENGTH);
  return !settlesOnPresetOrder(preset, fileDateOrder(file, sample), sample);
}

function chosenMapping(
  preset: MappingPreset,
  mapping: ColumnMapping,
  file: FileColumns
): ColumnMapping {
  const base = presetToMapping(preset, mapping.targetVehicle);
  const datePicked = !preset.dateParts && DATE_ORDERS.includes(mapping.dateFormat);
  return {
    ...base,
    columns: file.columns,
    dateFormat: datePicked ? mapping.dateFormat : base.dateFormat,
    distanceUnit:
      (preset.distanceUnit && mapping.distanceUnit) || file.distance || base.distanceUnit,
    volumeUnit: (preset.volumeUnit && mapping.volumeUnit) || file.volume?.unit || base.volumeUnit,
    categoryMap: { ...preset.categoryMap, ...mapping.categoryMap },
  };
}

function presetNativeCsv(
  preset: MappingPreset,
  text: string,
  { mapping, targetUnitsFor, timeZone }: ImportFormatOptions
): NativeCsvResult {
  const file = fileColumnsOf(preset, text);
  const chosen = chosenMapping(preset, mapping, file);
  const result = applyMapping(text, chosen, targetUnitsFor, timeZone);
  const notices = fileNotices(preset, file, text, chosen);
  return notices.length > 0 ? { ...result, notices } : result;
}

function presetFormat(preset: MappingPreset): ImportFormat {
  return {
    id: preset.id,
    label: preset.label,
    accept: CSV_ACCEPT,
    ...(preset.sourceVehicleColumn && { vehicleColumn: preset.sourceVehicleColumn }),
    detect: (sample) => detectSource(sampleHeaders(sample))?.id === preset.id,
    defaults: (sample) => presetDefaults(preset, sample),
    toNativeCsv: (text, opts) => presetNativeCsv(preset, text, opts),
  };
}

export const IMPORT_FORMATS: ImportFormat[] = [fuelioFormat, ...MAPPING_PRESETS.map(presetFormat)];

export type ImportProviderDescriptor = ProviderDescriptor<
  'import',
  void,
  ImportFormat,
  { accept: string[]; detect: true }
>;

export const IMPORT_PROVIDERS: Record<string, ImportProviderDescriptor> = Object.fromEntries(
  IMPORT_FORMATS.map((format) => [
    format.id,
    {
      capability: 'import',
      label: format.label,
      description: `Import expenses from a ${format.label} export`,
      scope: 'builtin',
      availability: alwaysAvailable,
      config: { schema: z.strictObject({}), fields: [] },
      secrets: [],
      connect: 'none',
      features: { accept: format.accept, detect: true },
      create: () => format,
    } satisfies ImportProviderDescriptor,
  ])
);

export function detectImportFormat(sample: string): ImportFormat | null {
  return IMPORT_FORMATS.find((format) => format.detect(sample)) ?? null;
}

export function importFormatList(): { formats: { id: string; label: string }[]; accept: string[] } {
  return {
    formats: IMPORT_FORMATS.map(({ id, label }) => ({ id, label })),
    accept: [...new Set([...CSV_ACCEPT, ...IMPORT_FORMATS.flatMap((format) => format.accept)])],
  };
}

export function findImportFormat(id: string | undefined): ImportFormat | null {
  return IMPORT_FORMATS.find((format) => format.id === id) ?? null;
}
