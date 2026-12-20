import Fuel from '@lucide/svelte/icons/fuel';
import Zap from '@lucide/svelte/icons/zap';
import Leaf from '@lucide/svelte/icons/leaf';
import { getLongFormLabel } from '#lib/utils/units.ts';
import { dateOnlyToISO, fromMinor, toDateInputValue, toMinor } from '#lib/utils/formatters.ts';
import {
	annuityPayment,
	calculatePayoffDateFromStart,
	loanPayment
} from '#lib/utils/financing-calculations.ts';
import type {
	Vehicle,
	VehicleFinancing,
	VehicleFormData,
	FinancingPaymentConfig,
	InterestMethod,
	DistanceUnit,
	VolumeUnit,
	ChargeUnit
} from '#lib/types/index.ts';

export type OwnershipType = 'own' | 'lease' | 'finance';

export interface FinancingFormState {
	financingType: 'loan' | 'lease' | 'own';
	provider: string;
	originalAmount: number;
	apr: number;
	termMonths: number;
	startDate: string | undefined;
	paymentAmount: number;
	frequency: FinancingPaymentConfig['frequency'];
	dayOfMonth: number;
	residualValue: number | undefined;
	mileageLimit: number | undefined;
	excessMileageFee: number | undefined;
	interestMethod: InterestMethod;
	firstPaymentDate: string | undefined;
	lenderPayment: number | undefined;
}

export interface UnitChoice {
	distanceUnit: DistanceUnit;
	volumeUnit: VolumeUnit;
	chargeUnit: ChargeUnit;
}

export interface AmortizationPreview {
	monthlyPayment: number;
	totalInterest: number;
	totalPayments: number;
	payoffDate: Date;
}

export type FinancingPayload = Partial<
	Omit<VehicleFinancing, 'id' | 'vehicleId' | 'createdAt' | 'updatedAt'>
>;

export const POWERTRAINS = [
	{ value: 'gas', label: 'Gas', icon: Fuel },
	{ value: 'electric', label: 'Electric', icon: Zap },
	{ value: 'hybrid', label: 'Hybrid', icon: Leaf }
] as const;

export function emptyVehicleForm(): VehicleFormData {
	return {
		make: '',
		model: '',
		year: new Date().getFullYear(),
		vehicleType: 'gas',
		vehicleKind: 'car',
		licensePlate: '',
		nickname: '',
		vin: '',
		initialMileage: undefined,
		purchasePrice: undefined,
		purchaseDate: ''
	};
}

export function emptyFinancingForm(): FinancingFormState {
	return {
		financingType: 'loan',
		provider: '',
		originalAmount: 0,
		apr: 0,
		termMonths: 60,
		startDate: undefined,
		paymentAmount: 0,
		frequency: 'monthly',
		dayOfMonth: 1,
		residualValue: undefined,
		mileageLimit: undefined,
		excessMileageFee: undefined,
		interestMethod: 'daily_simple',
		firstPaymentDate: undefined,
		lenderPayment: undefined
	};
}

export function vehicleFormFrom(vehicle: Vehicle): VehicleFormData {
	return {
		make: vehicle.make,
		model: vehicle.model,
		year: vehicle.year,
		vehicleType: vehicle.vehicleType,
		vehicleKind: vehicle.vehicleKind ?? 'car',
		licensePlate: vehicle.licensePlate || '',
		nickname: vehicle.nickname || '',
		vin: vehicle.vin || '',
		initialMileage: vehicle.initialMileage,
		purchasePrice: vehicle.purchasePrice,
		purchaseDate: vehicle.purchaseDate ? toDateInputValue(vehicle.purchaseDate) : ''
	};
}

export function financingFormFrom(financing: VehicleFinancing): FinancingFormState {
	return {
		financingType: financing.financingType,
		provider: financing.provider,
		originalAmount: financing.originalAmount,
		apr: financing.apr || 0,
		termMonths: financing.termMonths,
		startDate: toDateInputValue(financing.startDate),
		paymentAmount: financing.paymentAmount,
		frequency: financing.paymentFrequency,
		dayOfMonth: financing.paymentDayOfMonth || 1,
		residualValue: financing.residualValue,
		mileageLimit: financing.mileageLimit,
		excessMileageFee: financing.excessMileageFee,
		interestMethod: financing.interestMethod ?? 'monthly',
		firstPaymentDate: financing.firstPaymentDate
			? toDateInputValue(financing.firstPaymentDate)
			: undefined,
		lenderPayment: undefined
	};
}

export function unitChangeDescription(saved: UnitChoice | undefined, next: UnitChoice): string {
	if (!saved) return '';
	const changes = [
		['distance', saved.distanceUnit, next.distanceUnit],
		['fuel volume', saved.volumeUnit, next.volumeUnit],
		['charge', saved.chargeUnit, next.chargeUnit]
	] as const;
	const changed = changes.filter(([, from, to]) => from !== to);
	const summary = changed
		.map(([name, from, to]) => `${name} from ${getLongFormLabel(from)} to ${getLongFormLabel(to)}`)
		.join(' and ');
	const [, fromUnit, toUnit] = changed[0] ?? [];
	const inSentence = (unit: DistanceUnit | VolumeUnit | ChargeUnit) => {
		const label = getLongFormLabel(unit);
		return label.charAt(0).toLowerCase() + label.slice(1);
	};
	const example =
		fromUnit && toUnit
			? ` For example, a saved 100 ${inSentence(fromUnit)} would read 100 ${inSentence(toUnit)}.`
			: '';
	return `You're changing ${summary}. Readings already saved for this vehicle, such as its initial mileage, odometer entries, trips and fill-ups, are not converted: each number stays the same and is shown in the new units.${example} Only change units if they were set wrong.`;
}

export function amortizationFor(
	ownershipType: OwnershipType,
	form: FinancingFormState
): AmortizationPreview | null {
	if (
		ownershipType !== 'finance' ||
		form.financingType !== 'loan' ||
		form.originalAmount <= 0 ||
		!Number.isFinite(form.apr) ||
		form.apr < 0 ||
		form.termMonths <= 0
	) {
		return null;
	}

	const principal = form.originalAmount;
	const numPayments = form.termMonths;
	const { apr, interestMethod, startDate, firstPaymentDate } = form;
	const monthlyPayment =
		interestMethod === 'daily_simple'
			? loanPayment({
					principal,
					apr,
					termMonths: numPayments,
					interestMethod,
					startDate,
					firstPaymentDate
				})
			: annuityPayment(principal, apr, numPayments);

	const totalPayments = monthlyPayment * numPayments;
	const totalInterest = totalPayments - principal;

	const fromFirstPayment = interestMethod === 'daily_simple' && !!startDate && !!firstPaymentDate;
	const payoffDate = fromFirstPayment
		? calculatePayoffDateFromStart(firstPaymentDate, numPayments - 1)
		: calculatePayoffDateFromStart(startDate, numPayments);

	return {
		monthlyPayment: fromMinor(toMinor(monthlyPayment)),
		totalInterest: fromMinor(toMinor(totalInterest)),
		totalPayments: fromMinor(toMinor(totalPayments)),
		payoffDate
	};
}

export function loanTermsDiffer(saved: VehicleFinancing, form: FinancingFormState): boolean {
	return (
		saved.financingType !== form.financingType ||
		saved.originalAmount !== Number(form.originalAmount) ||
		(saved.apr ?? 0) !== Number(form.apr) ||
		saved.termMonths !== Number(form.termMonths) ||
		(saved.interestMethod ?? 'monthly') !== form.interestMethod ||
		(form.interestMethod === 'daily_simple' &&
			(toDateInputValue(saved.startDate) !== form.startDate ||
				(saved.firstPaymentDate ? toDateInputValue(saved.firstPaymentDate) : undefined) !==
					form.firstPaymentDate))
	);
}

export function payoffConfirmCopyFor(financing: VehicleFinancing | null): {
	title: string;
	description: string;
	confirmLabel: string;
} {
	if (!financing) return { title: '', description: '', confirmLabel: '' };
	const lender = financing.provider ? ` with ${financing.provider}` : '';
	if (financing.financingType === 'lease') {
		return {
			title: 'End the lease?',
			description: `Switching to Own ends the lease${lender}. It will no longer show on the Finance tab. Lease payments you already logged stay in your expenses.`,
			confirmLabel: 'End lease'
		};
	}
	return {
		title: 'Mark the loan as paid off?',
		description: `Switching to Own marks the loan${lender} as paid off. It will no longer show on the Finance tab. Loan payments you already logged stay in your expenses.`,
		confirmLabel: 'Mark paid off'
	};
}

export function optionalVehicleFields(form: VehicleFormData) {
	return {
		licensePlate: form.licensePlate || undefined,
		nickname: form.nickname || undefined,
		vin: form.vin ? form.vin.toUpperCase() : undefined,
		initialMileage: form.initialMileage ?? undefined,
		purchasePrice: form.purchasePrice ?? undefined,
		purchaseDate: form.purchaseDate ? dateOnlyToISO(form.purchaseDate) : undefined
	};
}

export function financingPayload(
	form: FinancingFormState,
	startDate: string,
	paymentAmount: number
): FinancingPayload {
	const financingData: FinancingPayload = {
		financingType: form.financingType,
		provider: form.provider,
		originalAmount: Number(form.originalAmount),
		termMonths: Number(form.termMonths),
		startDate: dateOnlyToISO(startDate),
		paymentAmount,
		paymentFrequency: form.frequency,
		paymentDayOfMonth: Number(form.dayOfMonth)
	};

	if (form.financingType === 'loan') {
		financingData.apr = Number(form.apr);
		if (form.interestMethod === 'daily_simple' && form.firstPaymentDate) {
			financingData.interestMethod = 'daily_simple';
			financingData.firstPaymentDate = dateOnlyToISO(form.firstPaymentDate);
		}
	}

	if (form.financingType === 'lease') {
		if (form.residualValue != null) {
			financingData.residualValue = Number(form.residualValue);
		}
		if (form.mileageLimit != null) {
			financingData.mileageLimit = Number(form.mileageLimit);
		}
		if (form.excessMileageFee != null) {
			financingData.excessMileageFee = Number(form.excessMileageFee);
		}
	}

	return financingData;
}
