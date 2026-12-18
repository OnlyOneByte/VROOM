import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import type { ExpenseCategory } from '../../db/types';
import { DistanceUnit, VolumeUnit } from '../../types';
import { csvDelimiter } from '../../utils/csv-delimiter';
import { alwaysAvailable, type ProviderDescriptor } from '../providers/descriptor';
import { fuelioFormat } from './fuelio-import';
import {
  applyMapping,
  type ColumnMapping,
  CSV_ACCEPT,
  type DateParts,
  type ImportDateFormat,
  type NativeField,
  type TargetUnitsResolver,
} from './import-mapping';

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

export interface ImportChoices {
  dateFormat?: ImportDateFormat;
  distanceUnit?: DistanceUnit;
  volumeUnit?: VolumeUnit;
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

const DAY_MONTH_YEAR = /^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}\b/;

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

export function inferDateOrder(sample: string, column: string): 'mdy' | 'dmy' | null {
  const rows = parseSampleRows(sample);
  const seen = new Set<'mdy' | 'dmy'>();
  for (const row of rows) {
    const match = DAY_MONTH_YEAR.exec(row[column] ?? '');
    if (!match) continue;
    const first = Number(match[1]);
    const second = Number(match[2]);
    if (first > 12 && second <= 12) seen.add('dmy');
    if (second > 12 && first <= 12) seen.add('mdy');
  }
  return seen.size === 1 ? [...seen][0] : null;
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

function presetDefaults(preset: MappingPreset, sample: string): ImportChoices | undefined {
  if (preset.dateParts || !preset.columns.date) return undefined;
  return {
    dateFormat: inferDateOrder(sample, preset.columns.date) ?? preset.dateFormat,
    distanceUnit: preset.distanceUnit,
    volumeUnit: preset.volumeUnit,
  };
}

function chosenMapping(preset: MappingPreset, mapping: ColumnMapping): ColumnMapping {
  const base = presetToMapping(preset, mapping.targetVehicle);
  const datePicked = !preset.dateParts && DATE_ORDERS.includes(mapping.dateFormat);
  return {
    ...base,
    dateFormat: datePicked ? mapping.dateFormat : base.dateFormat,
    distanceUnit: (preset.distanceUnit && mapping.distanceUnit) || base.distanceUnit,
    volumeUnit: (preset.volumeUnit && mapping.volumeUnit) || base.volumeUnit,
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
      applyMapping(text, chosenMapping(preset, mapping), targetUnitsFor, timeZone),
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
