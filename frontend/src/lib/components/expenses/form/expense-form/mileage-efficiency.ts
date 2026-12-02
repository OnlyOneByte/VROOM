import type { DistanceUnit, VolumeUnit } from '#lib/types/index.ts';
import { isElectricFuelType } from '#lib/utils/units.ts';

interface MileageEfficiency {
	calculatedMpg: number | null;
	calculatedEfficiency: number | null;
	showMpgCalculation: boolean;
}

export interface MileageEfficiencyInput {
	category: string;
	mileage: string;
	previousMileage: number | null | undefined;
	fuelType: string;
	volume: string;
	charge: string;
	distanceUnit: DistanceUnit;
	volumeUnit: VolumeUnit;
}

const HIDDEN: MileageEfficiency = {
	calculatedMpg: null,
	calculatedEfficiency: null,
	showMpgCalculation: false
};

const MIN_VALID_MPG = 5;
const MAX_VALID_MPG = 100;
const MIN_VALID_MI_KWH = 1;
const MAX_VALID_MI_KWH = 10;
const LOW_MPG = 15;
const EXCELLENT_MPG = 50;
const CHECK_MPG = 65;
const LOW_MI_KWH = 2;
const EXCELLENT_MI_KWH = 4;
const CHECK_MI_KWH = 6;

export const MILES_PER_UNIT: Record<DistanceUnit, number> = {
	miles: 1,
	kilometers: 1 / 1.609344
};

export const US_GALLONS_PER_UNIT: Record<VolumeUnit, number> = {
	gallons_us: 1,
	gallons_uk: 4.54609 / 3.785411784,
	liters: 1 / 3.785411784
};

export function convertVolume(value: number, from: VolumeUnit, to: VolumeUnit): number {
	return Math.round(((value * US_GALLONS_PER_UNIT[from]) / US_GALLONS_PER_UNIT[to]) * 1000) / 1000;
}

export function calculateMileageEfficiency(
	input: MileageEfficiencyInput
): MileageEfficiency | null {
	if (input.category !== 'fuel' || !input.mileage || !input.previousMileage) return null;

	const milesDriven = parseInt(input.mileage) - input.previousMileage;
	if (milesDriven <= 0) return HIDDEN;
	const canonicalMiles = milesDriven * MILES_PER_UNIT[input.distanceUnit];

	if (isElectricFuelType(input.fuelType) && input.charge) {
		const kwh = parseFloat(input.charge);
		if (!within(canonicalMiles / kwh, MIN_VALID_MI_KWH, MAX_VALID_MI_KWH)) return HIDDEN;
		return {
			calculatedMpg: null,
			calculatedEfficiency: round2(milesDriven / kwh),
			showMpgCalculation: true
		};
	}
	if (!isElectricFuelType(input.fuelType) && input.volume) {
		const volume = parseFloat(input.volume);
		const canonicalMpg = canonicalMiles / (volume * US_GALLONS_PER_UNIT[input.volumeUnit]);
		if (!within(canonicalMpg, MIN_VALID_MPG, MAX_VALID_MPG)) return HIDDEN;
		return {
			calculatedMpg: round2(milesDriven / volume),
			calculatedEfficiency: null,
			showMpgCalculation: true
		};
	}
	return HIDDEN;
}

export type EfficiencyRating = 'low' | 'excellent' | 'check' | null;

export function rateFuelEfficiency(
	distancePerVolume: number,
	distanceUnit: DistanceUnit,
	volumeUnit: VolumeUnit
): EfficiencyRating {
	const mpg = (distancePerVolume * MILES_PER_UNIT[distanceUnit]) / US_GALLONS_PER_UNIT[volumeUnit];
	return rate(mpg, LOW_MPG, EXCELLENT_MPG, CHECK_MPG);
}

export function rateChargeEfficiency(
	distancePerKwh: number,
	distanceUnit: DistanceUnit
): EfficiencyRating {
	return rate(
		distancePerKwh * MILES_PER_UNIT[distanceUnit],
		LOW_MI_KWH,
		EXCELLENT_MI_KWH,
		CHECK_MI_KWH
	);
}

export function distanceSinceLast(reading: string, last: number | null): number | null {
	const value = parseFloat(reading);
	return last && value > last ? value - last : null;
}

function rate(value: number, low: number, excellent: number, check: number): EfficiencyRating {
	if (value < low) return 'low';
	if (value > check) return 'check';
	if (value > excellent) return 'excellent';
	return null;
}

function within(value: number, min: number, max: number): boolean {
	return value >= min && value <= max;
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}
