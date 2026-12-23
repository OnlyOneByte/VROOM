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

type VolumeTerm = UnitTerm<VolumeUnit> & { sure: boolean };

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
  { ...UK, word: 'uk gallon', endings: ['', 's'], fuelio: 'part' },
  { ...UK, word: 'imp', fuelio: 'part' },
  { ...UK, word: 'imperial' },
  { ...UK, word: 'uk gal', endings: ['', 's'] },
  { ...UK, word: 'gallon uk' },
  { ...UK, word: 'gallons uk' },
  { ...UK, word: 'gal uk' },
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

function spelling(term: UnitTerm<unknown>): string {
  const endings = (term.endings ?? ['']).join('|');
  return `${term.word.replace(/ /g, '[^a-z]*')}(?:${endings})`;
}

function tokenPattern(term: UnitTerm<unknown>): RegExp {
  return new RegExp(`(?<![a-z])${spelling(term)}(?![a-z])`, 'i');
}

function wholeLabelPattern(term: UnitTerm<unknown>): RegExp {
  return new RegExp(`^[^a-z]*${spelling(term)}[^a-z]*$`, 'i');
}

function termIn<T extends UnitTerm<unknown>>(
  terms: T[],
  label: string,
  match: LabelMatch
): T | undefined {
  return terms.find((term) => {
    const pattern = match === 'fuelio' ? fuelioPattern(term) : tokenPattern(term);
    return pattern?.test(label) ?? false;
  });
}

export function distanceUnitInLabel(
  label: string,
  match: LabelMatch = 'token'
): DistanceUnit | null {
  return termIn(DISTANCE_TERMS, label, match)?.unit ?? null;
}

export function volumeUnitInLabel(label: string, match: LabelMatch = 'token'): VolumeLabel | null {
  const term = termIn(VOLUME_TERMS, label, match);
  return term ? { unit: term.unit, sure: term.sure } : null;
}

export function labelIsDistanceUnit(label: string): boolean {
  return DISTANCE_TERMS.some((term) => wholeLabelPattern(term).test(label));
}

export function labelIsVolumeUnit(label: string): boolean {
  return VOLUME_TERMS.some((term) => wholeLabelPattern(term).test(label));
}
