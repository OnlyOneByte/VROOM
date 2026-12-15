import { maxVehicleYear, VEHICLE_LIMITS } from '#lib/constants/limits.ts';
import type {
	VehicleFormData,
	VehicleFormErrors,
	FinancingFormErrors,
	InterestMethod,
	VehicleType
} from '#lib/types/index.ts';

export const DETAIL_FIELDS = [
	'vehicleKind',
	'nickname',
	'licensePlate',
	'vin',
	'purchasePrice',
	'purchaseDate'
] as const satisfies readonly (keyof VehicleFormData)[];

export function trackingFor(type: VehicleType) {
	return { trackFuel: type !== 'electric', trackCharging: type !== 'gas' };
}

export function detailsHaveValues(
	vehicle: VehicleFormData,
	tracking: { trackFuel: boolean; trackCharging: boolean }
): boolean {
	const defaults = trackingFor(vehicle.vehicleType);
	return (
		tracking.trackFuel !== defaults.trackFuel ||
		tracking.trackCharging !== defaults.trackCharging ||
		DETAIL_FIELDS.some(field => {
			const value = vehicle[field];
			return value != null && value !== '' && !(field === 'vehicleKind' && value === 'car');
		})
	);
}

interface FinancingFormData {
	financingType: 'loan' | 'lease' | 'own';
	provider: string;
	originalAmount: number;
	apr: number;
	termMonths: number;
	startDate: string | undefined;
	paymentAmount: number;
	interestMethod?: InterestMethod;
	firstPaymentDate?: string;
}

export function validateVehicleFields(
	vehicleForm: VehicleFormData,
	{ requireMileage = false } = {}
): VehicleFormErrors {
	const errors: VehicleFormErrors = {};

	if (!vehicleForm.make.trim()) {
		errors['make'] = 'Make is required';
	}

	if (!vehicleForm.model.trim()) {
		errors['model'] = 'Model is required';
	}

	if (vehicleForm.year < VEHICLE_LIMITS.MIN_YEAR || vehicleForm.year > maxVehicleYear()) {
		errors['year'] = 'Please enter a valid year';
	}

	if (vehicleForm.vin && vehicleForm.vin.trim()) {
		const vinRegex = /^[A-Z0-9]+$/i;
		if (!vinRegex.test(vehicleForm.vin)) {
			errors['vin'] = 'VIN must contain only letters and numbers';
		} else if (
			vehicleForm.vin.length < VEHICLE_LIMITS.VIN_MIN_LENGTH ||
			vehicleForm.vin.length > VEHICLE_LIMITS.VIN_MAX_LENGTH
		) {
			errors['vin'] =
				`VIN must be between ${VEHICLE_LIMITS.VIN_MIN_LENGTH} and ${VEHICLE_LIMITS.VIN_MAX_LENGTH} characters`;
		}
	}

	if (requireMileage && typeof vehicleForm.initialMileage !== 'number') {
		errors['initialMileage'] = "Enter today's odometer reading";
	} else if (vehicleForm.initialMileage !== undefined && vehicleForm.initialMileage < 0) {
		errors['initialMileage'] = 'Mileage cannot be negative';
	}

	if (vehicleForm.purchasePrice !== undefined && vehicleForm.purchasePrice < 0) {
		errors['purchasePrice'] = 'Purchase price cannot be negative';
	}

	return errors;
}

export function validateFinancingFields(
	financingForm: FinancingFormData,
	ownershipType: 'own' | 'lease' | 'finance'
): FinancingFormErrors {
	if (ownershipType === 'own') return {};

	const errors: FinancingFormErrors = {};

	if (!financingForm.provider.trim()) {
		errors['provider'] = 'Provider is required';
	}

	if (financingForm.originalAmount <= 0) {
		errors['originalAmount'] = 'Amount must be greater than 0';
	}

	if (financingForm.financingType === 'loan') {
		if (!Number.isFinite(financingForm.apr)) {
			errors['apr'] = 'APR is required';
		} else if (financingForm.apr < 0 || financingForm.apr > 50) {
			errors['apr'] = 'APR must be between 0% and 50%';
		}
		if (financingForm.interestMethod === 'daily_simple') {
			if (!financingForm.firstPaymentDate) {
				errors['firstPaymentDate'] = 'First payment date is required for daily interest';
			} else if (
				financingForm.startDate &&
				financingForm.firstPaymentDate <= financingForm.startDate
			) {
				errors['firstPaymentDate'] = 'First payment must be after the funding date';
			}
		}
	}

	if (financingForm.termMonths < 1 || financingForm.termMonths > 600) {
		errors['termMonths'] = 'Term must be between 1 and 600 months';
	}

	if (!financingForm.startDate) {
		errors['startDate'] = 'Start date is required';
	}

	if (financingForm.paymentAmount <= 0) {
		errors['paymentAmount'] = 'Payment amount must be greater than 0';
	}

	return errors;
}
