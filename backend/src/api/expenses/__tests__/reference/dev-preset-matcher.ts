import { parse } from 'csv-parse/sync';
import { csvDelimiter } from '../../../../utils/csv-delimiter';
import {
  applyMapping,
  type ColumnMapping,
  type ImportDateFormat,
  type TargetUnitsResolver,
} from '../../import-mapping';
import {
  type ImportChoices,
  MAPPING_PRESETS,
  type NativeCsvResult,
  presetToMapping,
} from '../../import-mapping-presets';

export const DEV_REFERENCE_COMMIT = '4cdae2b4689a';

const DATE_ORDERS: ImportDateFormat[] = ['mdy', 'dmy'];

const DAY_MONTH_YEAR = /^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}\b/;

const SAMPLE_PARSE_ATTEMPTS = 20;

function presetFor(source: string | undefined) {
  const preset = MAPPING_PRESETS.find((p) => p.id === source);
  if (!preset) throw new Error(`no preset ${source}`);
  return preset;
}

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

function inferDateOrder(sample: string, column: string): 'mdy' | 'dmy' | null {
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

export function devPresetDefaults(source: string, sample: string): ImportChoices | undefined {
  const preset = presetFor(source);
  if (preset.dateParts || !preset.columns.date) return undefined;
  return {
    dateFormat: inferDateOrder(sample, preset.columns.date) ?? preset.dateFormat,
    distanceUnit: preset.distanceUnit,
    volumeUnit: preset.volumeUnit,
  };
}

export function devPresetNativeCsv(
  text: string,
  mapping: ColumnMapping,
  targetUnitsFor: TargetUnitsResolver,
  timeZone?: string
): NativeCsvResult {
  const preset = presetFor(mapping.source);
  const base = presetToMapping(preset, mapping.targetVehicle);
  const datePicked = !preset.dateParts && DATE_ORDERS.includes(mapping.dateFormat);
  return applyMapping(
    text,
    {
      ...base,
      dateFormat: datePicked ? mapping.dateFormat : base.dateFormat,
      distanceUnit: (preset.distanceUnit && mapping.distanceUnit) || base.distanceUnit,
      volumeUnit: (preset.volumeUnit && mapping.volumeUnit) || base.volumeUnit,
      categoryMap: { ...preset.categoryMap, ...mapping.categoryMap },
    },
    targetUnitsFor,
    timeZone
  );
}
