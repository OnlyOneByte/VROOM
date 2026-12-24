import { DistanceUnit, VolumeUnit } from '../../types';

export interface VolumeLabel {
  unit: VolumeUnit;
  sure: boolean;
}

export type LabelMatch = 'token' | 'fuelio';

type FuelioCue = 'word' | 'part';

interface UnitTerm<U> {
  unit: U;
  word: string;
  endings?: string[];
  fuelio?: FuelioCue;
}

type VolumeTerm = UnitTerm<VolumeUnit> & { sure: boolean; qualifier?: true };

const DISTANCE_TERMS: UnitTerm<DistanceUnit>[] = [
  { unit: DistanceUnit.MILES, word: 'mi', fuelio: 'word' },
  { unit: DistanceUnit.MILES, word: 'mile', endings: ['', 's'], fuelio: 'part' },
  { unit: DistanceUnit.KILOMETERS, word: 'km', endings: ['', 's'], fuelio: 'word' },
  {
    unit: DistanceUnit.KILOMETERS,
    word: 'kilomet',
    endings: ['er', 'ers', 're', 'res'],
    fuelio: 'part',
  },
];

const US: Pick<VolumeTerm, 'unit' | 'sure'> = { unit: VolumeUnit.GALLONS_US, sure: true };
const UK: Pick<VolumeTerm, 'unit' | 'sure'> = { unit: VolumeUnit.GALLONS_UK, sure: true };
const ANY_GALLON: Pick<VolumeTerm, 'unit' | 'sure'> = { unit: VolumeUnit.GALLONS_US, sure: false };
const LITRES: Pick<VolumeTerm, 'unit' | 'sure'> = { unit: VolumeUnit.LITERS, sure: true };

const VOLUME_TERMS: VolumeTerm[] = [
  { ...US, word: 'us gallon', endings: ['', 's'], fuelio: 'part' },
  { ...US, word: 'us gal', endings: ['', 's'] },
  { ...US, word: 'gallon us' },
  { ...US, word: 'gallons us' },
  { ...US, word: 'gal us' },
  { ...US, word: 'gals us' },
  { ...UK, word: 'uk gallon', endings: ['', 's'], fuelio: 'part' },
  { ...UK, word: 'imperial gallon', endings: ['', 's'] },
  { ...UK, word: 'imperial gal', endings: ['', 's'] },
  { ...UK, word: 'imp gallon', endings: ['', 's'] },
  { ...UK, word: 'imp gal', endings: ['', 's'] },
  { ...UK, word: 'gallon imperial' },
  { ...UK, word: 'gallons imperial' },
  { ...UK, word: 'gal imperial' },
  { ...UK, word: 'gals imperial' },
  { ...UK, word: 'gallon imp' },
  { ...UK, word: 'gallons imp' },
  { ...UK, word: 'gal imp' },
  { ...UK, word: 'gals imp' },
  { ...UK, word: 'imp', fuelio: 'part' },
  { ...UK, word: 'imperial' },
  { ...UK, word: 'uk gal', endings: ['', 's'] },
  { ...UK, word: 'gallon uk' },
  { ...UK, word: 'gallons uk' },
  { ...UK, word: 'gal uk' },
  { ...UK, word: 'gals uk' },
  { ...US, word: 'us', qualifier: true },
  { ...UK, word: 'uk', qualifier: true },
  { ...ANY_GALLON, word: 'gallon', endings: ['', 's'], fuelio: 'part' },
  { ...ANY_GALLON, word: 'gal', endings: ['', 's'] },
  { ...LITRES, word: 'litre', endings: ['', 's'], fuelio: 'part' },
  { ...LITRES, word: 'liter', endings: ['', 's'], fuelio: 'part' },
  { ...LITRES, word: 'l' },
  { ...LITRES, word: 'lt' },
  { ...LITRES, word: 'ltr', endings: ['', 's'] },
];

function fuelioPattern(term: UnitTerm<unknown>): RegExp | null {
  if (!term.fuelio) return null;
  const text = term.word.replace(/ /g, '\\s*');
  return new RegExp(term.fuelio === 'word' ? `\\b${text}\\b` : text, 'i');
}

const CHOICE_SEPARATORS = '/|\\\\,;&+';

const WORD_GAP = `[^a-z${CHOICE_SEPARATORS}]*`;

const CHOICE_SEPARATOR = new RegExp(`[${CHOICE_SEPARATORS}]`);

function spelling(term: UnitTerm<unknown>): string {
  const endings = (term.endings ?? ['']).join('|');
  return `${term.word.replace(/ /g, WORD_GAP)}(?:${endings})`;
}

function everyTokenPattern(term: UnitTerm<unknown>): RegExp {
  return new RegExp(`(?<![a-z])${spelling(term)}(?![a-z])`, 'gi');
}

function fuelioTermIn<T extends UnitTerm<unknown>>(terms: T[], label: string): T | undefined {
  return terms.find((term) => fuelioPattern(term)?.test(label) ?? false);
}

export interface UnitLabel<U> {
  unit: U | null;
  sure: boolean;
  names: boolean;
  wholeLabel: boolean;
}

const DOTTED_ABBREVIATION = /(?<![a-z])([a-z])\.([a-z])\.?(?![a-z])/gi;

const UNIT_CONNECTOR = /(?<![a-z])(?:or|and|vs|versus)(?![a-z])/gi;

function termsNamedIn<T extends UnitTerm<unknown>>(terms: T[], label: string) {
  let rest = label.replace(DOTTED_ABBREVIATION, '$1$2');
  const named: T[] = [];
  for (const term of terms) {
    const found = rest.match(everyTokenPattern(term)) ?? [];
    named.push(...found.map(() => term));
    rest = rest.replace(everyTokenPattern(term), ' ');
  }
  const leftover = named.length > 1 ? rest.replace(UNIT_CONNECTOR, ' ') : rest;
  return {
    named,
    joined: named.length > 1 && (leftover !== rest || CHOICE_SEPARATOR.test(rest)),
    wholeLabel: named.length > 0 && !/[a-z]/i.test(leftover),
  };
}

export function readDistanceLabel(label: string): UnitLabel<DistanceUnit> {
  const { named, wholeLabel } = termsNamedIn(DISTANCE_TERMS, label);
  const units = [...new Set(named.map((term) => term.unit))];
  const unit = units.length === 1 ? (units[0] ?? null) : null;
  return { unit, sure: unit !== null, names: named.length > 0, wholeLabel };
}

function soleVolume(named: VolumeTerm[], joined: boolean): VolumeLabel | null {
  const sure = [...new Set(named.filter((term) => term.sure).map((term) => term.unit))];
  const bareGallons = named.filter((term) => !term.sure).length;
  const [unit, other] = sure;
  if (other !== undefined) return null;
  if (unit === undefined) return bareGallons > 0 ? { unit: ANY_GALLON.unit, sure: false } : null;
  const namedApart =
    joined || bareGallons > 1 || named.some((term) => term.sure && !term.qualifier);
  return bareGallons > 0 && namedApart ? null : { unit, sure: true };
}

export function readVolumeLabel(label: string): UnitLabel<VolumeUnit> {
  const found = termsNamedIn(VOLUME_TERMS, label);
  const named = found.named.some((term) => !term.qualifier) ? found.named : [];
  const volume = soleVolume(named, found.joined);
  return {
    unit: volume?.unit ?? null,
    sure: volume?.sure ?? false,
    names: named.length > 0,
    wholeLabel: found.wholeLabel && named.length > 0,
  };
}

export function distanceUnitInLabel(
  label: string,
  match: LabelMatch = 'token'
): DistanceUnit | null {
  if (match === 'token') return readDistanceLabel(label).unit;
  return fuelioTermIn(DISTANCE_TERMS, label)?.unit ?? null;
}

export function volumeUnitInLabel(label: string, match: LabelMatch = 'token'): VolumeLabel | null {
  if (match === 'token') {
    const { unit, sure } = readVolumeLabel(label);
    return unit ? { unit, sure } : null;
  }
  const term = fuelioTermIn(VOLUME_TERMS, label);
  return term ? { unit: term.unit, sure: term.sure } : null;
}
