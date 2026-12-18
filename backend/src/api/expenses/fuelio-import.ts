import { parse } from 'csv-parse/sync';
import { CONFIG } from '../../config';
import type { ExpenseCategory } from '../../db/types';
import { DistanceUnit, VolumeUnit } from '../../types';
import { csvDelimiter } from '../../utils/csv-delimiter';
import {
  CSV_ACCEPT,
  CsvMappingError,
  foreignWallClockMs,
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
  rowErrors: Map<number, string>;
  wallClockRows: Map<number, number>;
  notices: string[];
}

export const FUELIO_PARTIAL_FILL_TAG = 'partial fill';

interface FuelioParseOptions {
  targetVehicle: string;
  targetUnits: TargetUnits;
  includeCosts?: boolean;
  timeZone?: string;
  categoryMap?: Record<string, ExpenseCategory>;
  scale?: number;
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
  let inQuotes = false;
  for (const line of text.split(/\r?\n/)) {
    const marker = inQuotes ? null : /^\s*"?##\s*([A-Za-z]+)"?[,;\t]*\s*$/.exec(line);
    if (marker?.[1]) {
      current = marker[1].toLowerCase();
      blocks[current] = [];
      continue;
    }
    if (current && (inQuotes || line.trim() !== '')) blocks[current]?.push(line);
    if ((line.match(/"/g)?.length ?? 0) % 2 === 1) inQuotes = !inQuotes;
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

function vehicleDistanceUnit(vehicleRec: Record<string, string> | undefined): DistanceUnit | null {
  const value = cell(vehicleRec ?? {}, findKey(vehicleRec, /^distunit$/i)).trim();
  if (value === '0') return DistanceUnit.KILOMETERS;
  if (value === '1') return DistanceUnit.MILES;
  return null;
}

function stationName(raw: string): string {
  return raw
    .split(/\s+-(?=\s|$)/)
    .map((part) => part.trim())
    .filter((part) => part && part.toLowerCase() !== 'no name')
    .join(' - ');
}

function fuelioAmount(raw: string, scale: number): string {
  const value = normalizeDecimal(raw);
  const places = Math.round(Math.log10(scale));
  const match = /^(-?)(\d+)\.(\d+)$/.exec(value);
  if (!match?.[2] || !match[3] || match[3].length <= places) return value;
  const [, sign, whole, fraction] = match;
  const kept = fraction.slice(0, places);
  const total = Number(`${whole}${kept}`) + (Number(fraction[places]) >= 5 ? 1 : 0);
  const digits = String(total).padStart(places + 1, '0');
  return places === 0
    ? `${sign}${digits}`
    : `${sign}${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

function joinText(parts: string[]): string {
  return parts.filter(Boolean).join(' — ');
}

function buildLogRows(
  logRecords: Record<string, string>[],
  opts: FuelioParseOptions,
  dateFormat: ImportDateFormat
): { rows: NativeRow[]; wallClock: Map<number, number> } {
  const first = logRecords[0];
  const odoKey = findKey(first, /odo/i);
  const fuelKey = findKey(first, /^fuel\b/i);
  const dateKey = findKey(first, /^data$|^date$/i);
  const priceKey = findKey(first, /^price/i);
  const notesKey = findKey(first, /note/i);
  const missedKey = findKey(first, /missed/i);
  const fullKey = findKey(first, /^full$/i);
  const stationKey = findKey(first, /^city\b/i);
  const fileDistanceUnit = detectDistanceUnit(odoKey);
  const fileVolumeUnit = detectVolumeUnit(fuelKey);

  const wallClock = new Map<number, number>();
  const rows = logRecords.map((rec, index) => ({
    date: logDate(cell(rec, dateKey), index, dateFormat, opts.timeZone, wallClock),
    vehicle: opts.targetVehicle,
    category: 'fuel',
    amount: fuelioAmount(cell(rec, priceKey), opts.scale ?? 100),
    mileage: mapMileage(cell(rec, odoKey), fileDistanceUnit, opts.targetUnits.distanceUnit),
    volume: mapVolume(cell(rec, fuelKey), fileVolumeUnit, opts.targetUnits.volumeUnit),
    // Fuelio's numeric fuel-type codes have no reliable VROOM mapping, so the field stays blank.
    fuelType: '',
    description: joinText([stationName(cell(rec, stationKey)), cell(rec, notesKey).trim()]),
    tags: cell(rec, fullKey).trim() === '0' ? FUELIO_PARTIAL_FILL_TAG : '',
    missedFillup: cell(rec, missedKey).trim() === '1' ? 'true' : '',
  }));
  return { rows, wallClock };
}

function logDate(
  raw: string,
  index: number,
  dateFormat: ImportDateFormat,
  timeZone: string | undefined,
  wallClock: Map<number, number>
): string {
  const wallMs = foreignWallClockMs(raw, dateFormat);
  if (wallMs !== undefined) wallClock.set(index, wallMs);
  return normalizeForeignDate(raw, dateFormat, timeZone);
}

function costSkipReason(rec: Record<string, string>): string | undefined {
  if (cell(rec, findKey(rec, /^isincome$/i)).trim() === '1') {
    return 'This Fuelio entry is income, not an expense, so it is not imported';
  }
  if (cell(rec, findKey(rec, /^istemplate$/i)).trim() === '1') {
    return 'This Fuelio entry is a cost template, not a cost, so it is not imported';
  }
  return undefined;
}

function costMileage(
  raw: string,
  distanceUnit: DistanceUnit | null,
  opts: FuelioParseOptions
): string {
  const odo = Number(normalizeDecimal(raw));
  if (!Number.isFinite(odo) || odo <= 0) return '';
  return mapMileage(raw, distanceUnit, opts.targetUnits.distanceUnit);
}

function buildCostRows(
  sections: Record<string, string>,
  opts: FuelioParseOptions,
  dateFormat: ImportDateFormat,
  distanceUnit: DistanceUnit | null
): {
  rows: NativeRow[];
  unmapped: Set<string>;
  skipped: Map<number, string>;
  wallClock: Map<number, number>;
} {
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
  const cOdoKey = findKey(cFirst, /^odo$/i);

  const unmapped = new Set<string>();
  const skipped = new Map<number, string>();
  const wallClock = new Map<number, number>();
  const rows = costRecords.map((rec, index) => {
    const skipReason = costSkipReason(rec);
    if (skipReason) skipped.set(index, skipReason);
    const typeId = cell(rec, cTypeKey).trim();
    const catName = catById.get(typeId) ?? '';
    const label = catName || (typeId ? `Unknown category ${typeId}` : '');
    const mapped = opts.categoryMap?.[label] ?? FUELIO_COST_CATEGORY_MAP[catName.toLowerCase()];
    if (!mapped && label && !skipReason) unmapped.add(label);
    const title = cell(rec, cTitleKey).trim();
    const note = cell(rec, cNotesKey).trim();
    return {
      date: logDate(cell(rec, cDateKey), index, dateFormat, opts.timeZone, wallClock),
      vehicle: opts.targetVehicle,
      category: mapped ?? 'misc',
      amount: fuelioAmount(cell(rec, cCostKey), opts.scale ?? 100),
      mileage: costMileage(cell(rec, cOdoKey), distanceUnit, opts),
      volume: '',
      fuelType: '',
      description: joinText([title, note]) || label,
      tags: '',
      missedFillup: '',
    };
  });
  return { rows, unmapped, skipped, wallClock };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function uniqueIds(records: Record<string, string>[]): Set<string> | null {
  const key = findKey(records[0], /^uniqueid$/i);
  return key ? new Set(records.map((rec) => cell(rec, key).trim())) : null;
}

function pictureCount(sections: Record<string, string>, logRecords: Record<string, string>[]) {
  const pictures = parseBlock(sections.pictures);
  const idsByType: Record<string, Set<string> | null> = {
    '1': uniqueIds(logRecords),
    '2': uniqueIds(parseBlock(sections.costs)),
  };
  const typeKey = findKey(pictures[0], /^type$/i);
  const targetKey = findKey(pictures[0], /^target_?id$/i);
  if (!typeKey || !targetKey || (!idsByType['1'] && !idsByType['2'])) return pictures.length;
  return pictures.filter((pic) => {
    const ids = idsByType[cell(pic, typeKey).trim()];
    return ids === null || ids?.has(cell(pic, targetKey).trim());
  }).length;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const WORD_BACKTRACK = 40;

function shorten(text: string, max: number): string {
  const limit = max - 1;
  let end = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length > limit) break;
    end = index + segment.length;
  }
  const head = text.slice(0, end);
  if (/\s/.test(text.charAt(end))) return `${head.trimEnd()}…`;
  const space = head.search(/\s\S*$/);
  const cut = space > 0 && space >= limit - WORD_BACKTRACK ? head.slice(0, space) : head;
  return `${cut.trimEnd()}…`;
}

function fitDescriptions(rows: NativeRow[], skipped: Map<number, string>): number {
  const max = CONFIG.validation.expense.descriptionMaxLength;
  let shortened = 0;
  rows.forEach((row, index) => {
    if (row.description.length <= max) return;
    row.description = shorten(row.description, max);
    if (!skipped.has(index)) shortened += 1;
  });
  return shortened;
}

function sectionNotices(
  sections: Record<string, string>,
  logRecords: Record<string, string>[],
  shortened: number
): string[] {
  const notices: string[] = [];
  if (shortened > 0) {
    const max = CONFIG.validation.expense.descriptionMaxLength;
    notices.push(
      `${plural(shortened, 'entry has', 'entries have')} descriptions longer than ${max} characters. They were shortened to fit and end in "…".`
    );
  }
  const pictures = pictureCount(sections, logRecords);
  if (pictures > 0) {
    notices.push(
      `This file lists ${plural(pictures, 'photo', 'photos')}. Photos aren't part of a CSV import, so they were left out; attach them to the entries after importing.`
    );
  }
  const trips = parseBlock(sections.triplog).length;
  if (trips > 0) {
    notices.push(
      `This file has ${plural(trips, 'trip', 'trips')} in its trip log. Trips aren't part of an expense import, so they were left out; add them under Trips if you need them.`
    );
  }
  return notices;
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

  const logRecords = parseBlock(sections.log);
  const { rows: logRows, wallClock: logWallClock } = buildLogRows(logRecords, opts, dateFormat);
  const distanceUnit =
    detectDistanceUnit(findKey(logRecords[0], /odo/i)) ?? vehicleDistanceUnit(vehicleRec);
  const costs = includeCosts
    ? buildCostRows(sections, opts, dateFormat, distanceUnit)
    : {
        rows: [] as NativeRow[],
        unmapped: new Set<string>(),
        skipped: new Map<number, string>(),
        wallClock: new Map<number, number>(),
      };

  const rowErrors = new Map<number, string>();
  for (const [index, reason] of costs.skipped) rowErrors.set(logRows.length + index, reason);
  const wallClockRows = new Map(logWallClock);
  for (const [index, wallMs] of costs.wallClock) wallClockRows.set(logRows.length + index, wallMs);

  const rows = [...logRows, ...costs.rows];
  const shortened = fitDescriptions(rows, rowErrors);

  return {
    csv: stringifyNative(rows),
    unmappedCategories: [...costs.unmapped].sort(),
    rowErrors,
    wallClockRows,
    notices: sectionNotices(sections, logRecords, shortened),
  };
}

export const fuelioFormat: ImportFormat = {
  id: 'fuelio',
  label: 'Fuelio',
  accept: CSV_ACCEPT,
  detect: isFuelioExport,
  toNativeCsv: (text, { mapping, targetUnitsFor, timeZone, scale }) =>
    parseFuelioExport(text, {
      targetVehicle: mapping.targetVehicle ?? '',
      targetUnits: targetUnitsFor(mapping.targetVehicle ?? ''),
      includeCosts: true,
      timeZone,
      categoryMap: mapping.categoryMap,
      scale,
    }),
};
