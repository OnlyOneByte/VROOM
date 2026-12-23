import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import type { ExpenseCategory } from '../../db/types';
import { DistanceUnit, VolumeUnit } from '../../types';
import { csvDelimiter } from '../../utils/csv-delimiter';
import { alwaysAvailable, type ProviderDescriptor } from '../providers/descriptor';
import { fuelioFormat } from './fuelio-import';
import { readsAsImportDate } from './import-csv';
import {
  applyMapping,
  type ColumnMapping,
  CSV_ACCEPT,
  type DateParts,
  type ImportDateFormat,
  type NativeField,
  type PresetDates,
  readPresetDate,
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

const DAY_MONTH_ORDERS: readonly ImportDateFormat[] = ['mdy', 'dmy'];

const PICKABLE_DATE_FORMATS: readonly ImportDateFormat[] = [...DAY_MONTH_ORDERS, 'iso'];

function formatsReading(raw: string): ImportDateFormat[] {
  return PICKABLE_DATE_FORMATS.filter((format) => {
    const read = readPresetDate(raw, format);
    return read !== null && readsAsImportDate(read.date);
  });
}

export function detectDateFormat(sample: string, column: string): ImportDateFormat | null {
  let fitting: ImportDateFormat[] | null = null;
  for (const row of parseSampleRows(sample)) {
    const readings = formatsReading(row[column] ?? '');
    if (readings.length === 0) continue;
    fitting = fitting ? fitting.filter((format) => readings.includes(format)) : readings;
  }
  return fitting?.length === 1 ? (fitting[0] ?? null) : null;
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

const BRACKETED_LABEL = /^(.*?)\s*[([]([^()[\]]*)[)\]]\s*$/;

interface UnitColumn {
  read: (label: string) => UnitLabel<unknown>;
  other: (label: string) => UnitLabel<unknown>;
}

const UNIT_COLUMNS: Partial<Record<NativeField, UnitColumn>> = {
  mileage: { read: readDistanceLabel, other: readVolumeLabel },
  volume: { read: readVolumeLabel, other: readDistanceLabel },
};

const LOOSELY_MATCHED_FIELDS: readonly NativeField[] = ['date', 'mileage', 'volume'];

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
  dateFormat: ImportDateFormat | null
): ImportChoiceField[] {
  const unresolved: ImportChoiceField[] = [];
  if (!dateFormat) unresolved.push('dateFormat');
  if (preset.distanceUnit && !file.distance) unresolved.push('distanceUnit');
  if (preset.volumeUnit && !file.volume?.sure) unresolved.push('volumeUnit');
  return unresolved;
}

function presetDefaults(preset: MappingPreset, sample: string): ImportChoices | undefined {
  if (preset.dateParts || !preset.columns.date) return undefined;
  const file = fileColumnsOf(preset, sample);
  const dateFormat = detectDateFormat(sample, file.columns.date ?? preset.columns.date);
  return {
    dateFormat: dateFormat ?? preset.dateFormat,
    distanceUnit: file.distance ?? preset.distanceUnit,
    volumeUnit: file.volume?.unit ?? preset.volumeUnit,
    unresolved: unresolvedChoices(preset, file, dateFormat),
  };
}

function chosenDateFormat(preset: MappingPreset, mapping: ColumnMapping): ImportDateFormat {
  if (preset.dateParts) return preset.dateFormat;
  const pickable = mapping.dateFormatPicked ? PICKABLE_DATE_FORMATS : DAY_MONTH_ORDERS;
  return pickable.includes(mapping.dateFormat) ? mapping.dateFormat : preset.dateFormat;
}

function presetDates(preset: MappingPreset, mapping: ColumnMapping): PresetDates {
  const format = chosenDateFormat(preset, mapping);
  if (mapping.dateFormatPicked) return { keyFormat: preset.dateFormat, readFormats: [format] };
  const readsIso = mapping.dateFormat === 'iso' && format !== 'iso';
  return { keyFormat: format, readFormats: readsIso ? [format, 'iso'] : [format] };
}

function chosenMapping(preset: MappingPreset, mapping: ColumnMapping, text: string): ColumnMapping {
  const base = presetToMapping(preset, mapping.targetVehicle);
  const file = fileColumnsOf(preset, text);
  return {
    ...base,
    columns: file.columns,
    dateFormat: chosenDateFormat(preset, mapping),
    ...(!preset.dateParts && { presetDates: presetDates(preset, mapping) }),
    distanceUnit:
      (preset.distanceUnit && mapping.distanceUnit) || file.distance || base.distanceUnit,
    volumeUnit: (preset.volumeUnit && mapping.volumeUnit) || file.volume?.unit || base.volumeUnit,
    categoryMap: { ...preset.categoryMap, ...mapping.categoryMap },
  };
}

function presetFormat(preset: MappingPreset): ImportFormat {
  return {
    id: preset.id,
    label: preset.label,
    accept: CSV_ACCEPT,
    ...(preset.sourceVehicleColumn && { vehicleColumn: preset.sourceVehicleColumn }),
    detect: (sample) => detectSource(sampleHeaders(sample))?.id === preset.id,
    defaults: (sample) => presetDefaults(preset, sample),
    toNativeCsv: (text, { mapping, targetUnitsFor, timeZone }) =>
      applyMapping(text, chosenMapping(preset, mapping, text), targetUnitsFor, timeZone),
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
