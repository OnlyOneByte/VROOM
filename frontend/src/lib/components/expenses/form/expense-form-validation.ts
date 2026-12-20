import { getVolumeUnitLabel, getChargeUnitLabel, isElectricFuelType } from '#lib/utils/units.ts';
import { formatNumber, minorUnitScale, toDateInputValue } from '#lib/utils/formatters.ts';
import type { Vehicle, VolumeUnit, ChargeUnit } from '#lib/types/index.ts';
import { EXPENSE_LIMITS } from '#lib/constants/limits.ts';
import { m } from '#lib/paraglide/messages.js';

const MINOR_UNIT_TOLERANCE = 1e-6;
export const HISTORY_LIMIT = 100;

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
	expenseId?: string;
	formData: Record<string, string | string[]>;
}

export function validateExpenseField(field: string, ctx: ValidationContext): string | null {
	if (field === 'tags') return null;

	const value = ctx.formData[field];

	switch (field) {
		case 'vehicleId':
			if (!value) return m.expf_v_select_vehicle();
			break;

		case 'category':
			if (!value) return m.expf_v_select_category();
			break;

		case 'amount': {
			const amount = parseFloat(value as string);
			if (!value || amount <= 0) return m.expf_v_amount_positive();
			if (amount > EXPENSE_LIMITS.MAX_AMOUNT) {
				return m.expf_v_amount_max({ max: formatNumber(EXPENSE_LIMITS.MAX_AMOUNT, 0) });
			}
			if (!fitsMinorUnit(amount, ctx.currency ?? ctx.vehicle?.ownerCurrency)) {
				const digits = Math.log10(minorUnitScale(ctx.currency ?? ctx.vehicle?.ownerCurrency));
				if (digits === 1) return m.expf_v_amount_decimals_one({ digits });
				return digits > 0 ? m.expf_v_amount_decimals({ digits }) : m.expf_v_amount_whole();
			}
			break;
		}
		case 'date': {
			if (!value) return m.expf_v_date_required();
			// new Date('YYYY-MM-DD') parses as UTC, so compare calendar-day strings instead.
			const todayStr = toDateInputValue(new Date());
			if ((value as string) > todayStr) return m.expf_v_date_future();
			break;
		}
		case 'volume': {
			if (
				ctx.category === 'fuel' &&
				!isElectricFuelType((ctx.formData['fuelType'] as string) || null)
			) {
				const volume = parseFloat(value as string);
				const unitLabel = getVolumeUnitLabel(ctx.volumeUnit);
				if (!value || volume <= 0) return m.expf_v_unit_required_fuel({ unit: unitLabel });
				if (volume > 1000) return m.expf_v_unit_too_large({ unit: unitLabel });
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
				if (!value || charge <= 0) return m.expf_v_unit_required_charge({ unit: unitLabel });
				if (charge > 1000) return m.expf_v_unit_too_large({ unit: unitLabel });
			}
			break;
		}
		case 'mileage':
			return validateMileage(value as string, ctx);

		case 'fuelType': {
			if (value && (value as string).length > 50) {
				return m.expf_v_fuel_type_length();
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
		return ctx.category === 'fuel' ? m.expf_v_mileage_required_fuel() : m.expf_v_mileage_positive();
	}

	if (ctx.vehicle?.initialMileage && mileage < ctx.vehicle.initialMileage) {
		return m.expf_v_mileage_below_initial();
	}

	const day: string = (ctx.formData['date'] as string) || toDateInputValue(new Date());
	const readings = ctx.allVehicleExpenses.flatMap(e =>
		e.id === ctx.expenseId || e.mileage == null
			? []
			: [{ day: toDateInputValue(e.date), mileage: e.mileage }]
	);
	const from =
		ctx.allVehicleExpenses.length >= HISTORY_LIMIT &&
		readings.reduce((d, r) => (!d || r.day < d ? r.day : d), '');
	const earlier = from && day <= from ? [] : readings.filter(r => r.day < day);
	const later = from && day < from ? [] : readings.filter(r => r.day > day);
	const earlierDay = earlier.reduce((d, r) => (r.day > d ? r.day : d), '');
	const laterDay = later.reduce((d, r) => (!d || r.day < d ? r.day : d), '');
	const before = Math.max(...earlier.filter(r => r.day === earlierDay).map(r => r.mileage));
	const after = Math.min(...later.filter(r => r.day === laterDay).map(r => r.mileage));

	if (mileage <= before) {
		return m.expf_v_mileage_after_earlier({ reading: formatNumber(before, 0) });
	}
	if (mileage >= after) {
		return m.expf_v_mileage_before_later({ reading: formatNumber(after, 0) });
	}

	return null;
}
