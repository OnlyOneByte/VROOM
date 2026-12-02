import { getVolumeUnitLabel, getChargeUnitLabel, isElectricFuelType } from '#lib/utils/units.ts';
import { formatNumber, minorUnitScale, toDateInputValue } from '#lib/utils/formatters.ts';
import type { Vehicle, VolumeUnit, ChargeUnit } from '#lib/types/index.ts';
import { EXPENSE_LIMITS } from '#lib/constants/limits.ts';

const MINOR_UNIT_TOLERANCE = 1e-6;

function fitsMinorUnit(amount: number, currency?: string): boolean {
	const minor = amount * minorUnitScale(currency);
	return Math.abs(minor - Math.round(minor)) < MINOR_UNIT_TOLERANCE;
}

export function hasMileageEntry(value: unknown): boolean {
	return value != null && value !== '';
}

interface ValidationContext {
	category: string;
	vehicle: Vehicle | null;
	currency?: string;
	volumeUnit: VolumeUnit;
	chargeUnit: ChargeUnit;
	allVehicleExpenses: Array<{ id: string; date: string; mileage?: number }>;
	historyFrom?: string | null;
	expenseId?: string;
	formData: Record<string, string | string[]>;
}

export function validateExpenseField(field: string, ctx: ValidationContext): string | null {
	if (field === 'tags') return null;

	const value = ctx.formData[field];

	switch (field) {
		case 'vehicleId':
			if (!value) return 'Please select a vehicle';
			break;

		case 'category':
			if (!value) return 'Please select a category';
			break;

		case 'amount': {
			const amount = parseFloat(value as string);
			if (!value || amount <= 0) return 'Amount must be greater than 0';
			if (amount > EXPENSE_LIMITS.MAX_AMOUNT) {
				return `Amount must be ${formatNumber(EXPENSE_LIMITS.MAX_AMOUNT, 0)} or less`;
			}
			if (!fitsMinorUnit(amount, ctx.currency ?? ctx.vehicle?.ownerCurrency)) {
				const digits = Math.log10(minorUnitScale(ctx.currency ?? ctx.vehicle?.ownerCurrency));
				return digits > 0
					? `Amount can have at most ${digits} decimal places`
					: 'Amount must be a whole number';
			}
			break;
		}
		case 'date': {
			if (!value) return 'Date is required';
			// new Date('YYYY-MM-DD') parses as UTC, so compare calendar-day strings instead.
			const todayStr = toDateInputValue(new Date());
			if ((value as string) > todayStr) return 'Date cannot be in the future';
			break;
		}
		case 'volume': {
			if (
				ctx.category === 'fuel' &&
				!isElectricFuelType((ctx.formData['fuelType'] as string) || null)
			) {
				const volume = parseFloat(value as string);
				const unitLabel = getVolumeUnitLabel(ctx.volumeUnit);
				if (!value || volume <= 0) return `${unitLabel} required for fuel expenses`;
				if (volume > 1000) return `${unitLabel} seems too large`;
			}
			break;
		}
		case 'charge': {
			if (
				ctx.category === 'fuel' &&
				isElectricFuelType((ctx.formData['fuelType'] as string) || null)
			) {
				const charge = parseFloat(value as string);
				const unitLabel = getChargeUnitLabel(ctx.chargeUnit);
				if (!value || charge <= 0) return `${unitLabel} required for charging expenses`;
				if (charge > 1000) return `${unitLabel} seems too large`;
			}
			break;
		}
		case 'mileage':
			return validateMileage(value as string, ctx);

		case 'fuelType': {
			if (value && (value as string).length > 50) {
				return 'Fuel type must be 50 characters or less';
			}
			break;
		}
	}
	return null;
}

function validateMileage(value: string, ctx: ValidationContext): string | null {
	if (!hasMileageEntry(value) && ctx.category !== 'fuel') return null;

	const mileage = parseInt(value);
	if (!hasMileageEntry(value) || mileage <= 0) {
		return ctx.category === 'fuel'
			? 'Mileage required for fuel expenses'
			: 'Mileage must be greater than 0';
	}

	if (ctx.vehicle?.initialMileage && mileage < ctx.vehicle.initialMileage) {
		return 'Mileage cannot be less than initial mileage';
	}

	const currentDateStr: string = (ctx.formData['date'] as string) || toDateInputValue(new Date());
	const { before, after } = odometerNeighbours(
		ctx.allVehicleExpenses.filter(exp => exp.id !== ctx.expenseId),
		currentDateStr,
		ctx.historyFrom ?? null
	);

	if (before != null && mileage <= before) {
		return `Mileage must be greater than ${formatNumber(before, 0)} (from earlier entry)`;
	}
	if (after != null && mileage >= after) {
		return `Mileage must be less than ${formatNumber(after, 0)} (from later entry)`;
	}

	return null;
}

export function odometerNeighbours(
	entries: Array<{ date: string; mileage?: number | null }>,
	day: string,
	historyFrom: string | null
): { before: number | null; after: number | null } {
	const readings = entries.flatMap(entry =>
		entry.mileage == null
			? []
			: [{ day: toDateInputValue(new Date(entry.date)), mileage: entry.mileage }]
	);
	const earlier = readings.filter(r => r.day < day);
	const later = readings.filter(r => r.day > day);
	const earlierDay = earlier.reduce<string | null>((d, r) => (d && d > r.day ? d : r.day), null);
	const laterDay = later.reduce<string | null>((d, r) => (d && d < r.day ? d : r.day), null);
	const knowsEarlier = historyFrom == null || day > historyFrom;
	const knowsLater = historyFrom == null || day >= historyFrom;
	return {
		before:
			knowsEarlier && earlierDay
				? Math.max(...earlier.filter(r => r.day === earlierDay).map(r => r.mileage))
				: null,
		after:
			knowsLater && laterDay
				? Math.min(...later.filter(r => r.day === laterDay).map(r => r.mileage))
				: null
	};
}
