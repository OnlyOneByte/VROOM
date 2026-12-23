import { DistanceUnit, VolumeUnit } from '../../types';

export interface VolumeLabel {
  unit: VolumeUnit;
  sure: boolean;
}

const MILES_LABEL = /\bmi\b|mile/i;
const KILOMETERS_LABEL = /\bkms?\b|kilomet/i;
const US_GALLONS_LABEL = /us\s*gal|gal(?:lon)?s?\W*us\b/i;
const UK_GALLONS_LABEL = /uk\s*gal|gal(?:lon)?s?\W*uk\b|imp/i;
const GALLONS_LABEL = /\bgal|gallon/i;
const LITERS_LABEL = /litre|liter|\bl\b|\blt\b|\bltrs?\b/i;

export function distanceUnitInLabel(label: string): DistanceUnit | null {
  if (MILES_LABEL.test(label)) return DistanceUnit.MILES;
  if (KILOMETERS_LABEL.test(label)) return DistanceUnit.KILOMETERS;
  return null;
}

export function volumeUnitInLabel(label: string): VolumeLabel | null {
  if (US_GALLONS_LABEL.test(label)) return { unit: VolumeUnit.GALLONS_US, sure: true };
  if (UK_GALLONS_LABEL.test(label)) return { unit: VolumeUnit.GALLONS_UK, sure: true };
  if (GALLONS_LABEL.test(label)) return { unit: VolumeUnit.GALLONS_US, sure: false };
  if (LITERS_LABEL.test(label)) return { unit: VolumeUnit.LITERS, sure: true };
  return null;
}
