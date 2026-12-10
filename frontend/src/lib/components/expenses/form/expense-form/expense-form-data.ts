import type { ChargerType, LocationPrecision } from '#lib/types/index.ts';
import type { LocationFix } from '#lib/location/position.ts';
import { toDateInputValue } from '#lib/utils/formatters.ts';

export interface ExpenseFormData {
	vehicleId: string;
	tags: string[];
	category: string;
	amount: string;
	date: string;
	mileage: string;
	volume: string;
	charge: string;
	fuelType: string;
	chargerType: ChargerType | '';
	description: string;
	location: string;
	point: LocationFix | null;
	pointPrecision: LocationPrecision | null;
	pointEdited: boolean;
	missedFillup: boolean;
}

export function pointFrom(entry: {
	latE6?: number | null;
	lngE6?: number | null;
}): LocationFix | null {
	return typeof entry.latE6 === 'number' && typeof entry.lngE6 === 'number'
		? { latE6: entry.latE6, lngE6: entry.lngE6, accuracyM: null }
		: null;
}

export function createEmptyFormData(today: Date = new Date()): ExpenseFormData {
	return {
		vehicleId: '',
		tags: [],
		category: '',
		amount: '',
		date: toDateInputValue(today),
		mileage: '',
		volume: '',
		charge: '',
		fuelType: '',
		chargerType: '',
		description: '',
		location: '',
		point: null,
		pointPrecision: null,
		pointEdited: false,
		missedFillup: false
	};
}
