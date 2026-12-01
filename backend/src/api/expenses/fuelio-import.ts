import { parse } from 'csv-parse/sync';
import type { ExpenseCategory } from '../../db/types';
import { DistanceUnit, VolumeUnit } from '../../types';
import { csvDelimiter } from '../../utils/csv-delimiter';
import {
  CSV_ACCEPT,
  CsvMappingError,
  type ImportDateFormat,
  mapMileage,
  mapVolume,
  type NativeField,
  normalizeDecimal,
  normalizeForeignDate,
  stringifyNative,
  type TargetUnits,
} from './import-mapping';
import type { ImportFormat } from './import-mapping-presets';

export class FuelioParseError extends CsvMappingError {}

interface FuelioParseResult {
  csv: string;
  unmappedCategories: string[];
}

interface FuelioParseOptions {
  targetVehicle: string;
  targetUnits: TargetUnits;
  includeCosts?: boolean;
  timeZone?: string;
  categoryMap?: Record<string, ExpenseCategory>;
}

const FUELIO_COST_CATEGORY_MAP: Record<string, ExpenseCategory> = {
  service: 'maintenance',
  maintenance: 'maintenance',
  repair: 'maintenance',
  repairs: 'maintenance',
  tires: 'maintenance',
  'oil change': 'maintenance',
  insurance: 'financial',
  loan: 'financial',
  finance: 'financial',
  registration: 'regulatory',
  inspection: 'regulatory',
  tax: 'regulatory',
  fine: 'regulatory',
  fines: 'regulatory',
  accessories: 'enhancement',
  accessory: 'enhancement',
  tuning: 'enhancement',
  detailing: 'enhancement',
  parking: 'misc',
  toll: 'misc',
  tolls: 'misc',
  wash: 'misc',
  'car wash': 'misc',
};

type NativeRow = Record<NativeField, string>;

export function isFuelioExport(text: string): boolean {
  return /^\s*"?##\s*Vehicle"?/im.test(text) && /^\s*"?##\s*Log"?/im.test(text);
}

function splitSections(text: string): Record<string, string> {
  const blocks: Record<string, string[]> = {};
  let current: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*"?##\s*([A-Za-z]+)"?[,;\t]*\s*$/.exec(line);
    if (marker?.[1]) {
      current = marker[1].toLowerCase();
      blocks[current] = [];
      continue;
    }
    if (current && line.trim() !== '') blocks[current]?.push(line);
  }
  return Object.fromEntries(Object.entries(blocks).map(([k, v]) => [k, v.join('\n')]));
}

function parseBlock(block: string | undefined): Record<string, string>[] {
  if (!block?.trim()) return [];
  try {
    return parse(block, {
      bom: true,
      delimiter: csvDelimiter(block),
      columns: true,
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
    }) as Record<string, string>[];
  } catch (err) {
    throw new FuelioParseError(
      `Could not read the Fuelio export: ${err instanceof Error ? err.message : 'unknown error'}`
    );
  }
}

function findKey(record: Record<string, string> | undefined, re: RegExp): string | undefined {
  return record ? Object.keys(record).find((k) => re.test(k)) : undefined;
}

function cell(rec: Record<string, string>, key: string | undefined): string {
  return key ? (rec[key] ?? '') : '';
}

function detectDistanceUnit(odoKey: string | undefined): DistanceUnit | null {
  if (!odoKey) return null;
  if (/\bmi\b|mile/i.test(odoKey)) return DistanceUnit.MILES;
  if (/\bkm\b|kilomet/i.test(odoKey)) return DistanceUnit.KILOMETERS;
  return null;
}

function detectVolumeUnit(fuelKey: string | undefined): VolumeUnit | null {
  if (!fuelKey) return null;
  if (/us\s*gallon/i.test(fuelKey)) return VolumeUnit.GALLONS_US;
  if (/uk\s*gallon|imp/i.test(fuelKey)) return VolumeUnit.GALLONS_UK;
  if (/gallon/i.test(fuelKey)) return VolumeUnit.GALLONS_US;
  if (/litre|liter/i.test(fuelKey)) return VolumeUnit.LITERS;
  return null;
}

function resolveDateFormat(fmt: string | undefined): ImportDateFormat {
  const f = (fmt ?? '').toLowerCase().trim();
  if (f.startsWith('y')) return 'iso';
  const di = f.indexOf('d');
  const mi = f.indexOf('m');
  if (di !== -1 && mi !== -1) return di < mi ? 'dmy' : 'mdy';
  return 'iso';
}

function buildLogRows(
  logRecords: Record<string, string>[],
  opts: FuelioParseOptions,
  dateFormat: ImportDateFormat
): NativeRow[] {
  const first = logRecords[0];
  const odoKey = findKey(first, /odo/i);
  const fuelKey = findKey(first, /^fuel\b/i);
  const dateKey = findKey(first, /^data$|^date$/i);
  const priceKey = findKey(first, /^price/i);
  const notesKey = findKey(first, /note/i);
  const missedKey = findKey(first, /missed/i);
  const fileDistanceUnit = detectDistanceUnit(odoKey);
  const fileVolumeUnit = detectVolumeUnit(fuelKey);

  return logRecords.map((rec) => ({
    date: normalizeForeignDate(cell(rec, dateKey), dateFormat, opts.timeZone),
    vehicle: opts.targetVehicle,
    category: 'fuel',
    amount: normalizeDecimal(cell(rec, priceKey)),
    mileage: mapMileage(cell(rec, odoKey), fileDistanceUnit, opts.targetUnits.distanceUnit),
    volume: mapVolume(cell(rec, fuelKey), fileVolumeUnit, opts.targetUnits.volumeUnit),
    // Fuelio's numeric fuel-type codes have no reliable VROOM mapping, so the field stays blank.
    fuelType: '',
    description: cell(rec, notesKey),
    tags: '',
    missedFillup: cell(rec, missedKey).trim() === '1' ? 'true' : '',
  }));
}

function buildCostRows(
  sections: Record<string, string>,
  opts: FuelioParseOptions,
  dateFormat: ImportDateFormat
): { rows: NativeRow[]; unmapped: Set<string> } {
  const catById = new Map<string, string>();
  for (const cat of parseBlock(sections.costcategories)) {
    const idKey = findKey(cat, /costtypeid|^id$/i);
    const nmKey = findKey(cat, /^name$/i);
    if (idKey && nmKey && cat[idKey]) catById.set(cat[idKey].trim(), (cat[nmKey] ?? '').trim());
  }

  const costRecords = parseBlock(sections.costs);
  const cFirst = costRecords[0];
  const cDateKey = findKey(cFirst, /^date$/i);
  const cTitleKey = findKey(cFirst, /^costtitle$|^title$/i);
  const cTypeKey = findKey(cFirst, /costtypeid/i);
  const cCostKey = findKey(cFirst, /^cost$|^amount$/i);
  const cNotesKey = findKey(cFirst, /note/i);

  const unmapped = new Set<string>();
  const rows = costRecords.map((rec) => {
    const typeId = cell(rec, cTypeKey).trim();
    const catName = catById.get(typeId) ?? '';
    const label = catName || (typeId ? `Unknown category ${typeId}` : '');
    const mapped = opts.categoryMap?.[label] ?? FUELIO_COST_CATEGORY_MAP[catName.toLowerCase()];
    if (!mapped && label) unmapped.add(label);
    const title = cell(rec, cTitleKey).trim();
    const note = cell(rec, cNotesKey).trim();
    return {
      date: normalizeForeignDate(cell(rec, cDateKey), dateFormat, opts.timeZone),
      vehicle: opts.targetVehicle,
      category: mapped ?? 'misc',
      amount: normalizeDecimal(cell(rec, cCostKey)),
      mileage: '',
      volume: '',
      fuelType: '',
      description: [title, note].filter(Boolean).join(' — ') || label,
      tags: '',
      missedFillup: '',
    };
  });
  return { rows, unmapped };
}

export function parseFuelioExport(text: string, opts: FuelioParseOptions): FuelioParseResult {
  if (!isFuelioExport(text)) {
    throw new FuelioParseError(
      'This does not look like a Fuelio export (no "## Vehicle"/"## Log" sections).'
    );
  }
  const includeCosts = opts.includeCosts ?? true;
  const sections = splitSections(text);

  const vehicleRec = parseBlock(sections.vehicle)[0];
  const dateFmtKey = findKey(vehicleRec, /importcsvdateformat|dateformat/i);
  const dateFormat = resolveDateFormat(dateFmtKey ? vehicleRec?.[dateFmtKey] : undefined);

  const logRows = buildLogRows(parseBlock(sections.log), opts, dateFormat);
  const costs = includeCosts
    ? buildCostRows(sections, opts, dateFormat)
    : { rows: [] as NativeRow[], unmapped: new Set<string>() };

  return {
    csv: stringifyNative([...logRows, ...costs.rows]),
    unmappedCategories: [...costs.unmapped].sort(),
  };
}

export const fuelioFormat: ImportFormat = {
  id: 'fuelio',
  label: 'Fuelio',
  accept: CSV_ACCEPT,
  detect: isFuelioExport,
  toNativeCsv: (text, { mapping, targetUnitsFor, timeZone }) => ({
    ...parseFuelioExport(text, {
      targetVehicle: mapping.targetVehicle ?? '',
      targetUnits: targetUnitsFor(mapping.targetVehicle ?? ''),
      includeCosts: true,
      timeZone,
      categoryMap: mapping.categoryMap,
    }),
    rowErrors: new Map(),
  }),
};
