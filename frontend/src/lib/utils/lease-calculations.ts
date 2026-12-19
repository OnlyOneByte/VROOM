import type { VehicleFinancing } from '#lib/types/index.ts';
import { addMonthsClamped } from './financing-days';

const DEV = import.meta.env.DEV;

interface LeaseMetrics {
	monthsRemaining: number;
	daysRemaining: number;
	mileageUsed: number;
	mileageRemaining: number;
	projectedFinalMileage: number;
	projectedExcessMiles: number;
	projectedExcessFee: number;
	isOverMileage: boolean;
}

export function leaseTotalMileageAllowance(financing: VehicleFinancing): number {
	const leaseYears = financing.termMonths > 0 ? financing.termMonths / 12 : 1;
	return (financing.mileageLimit || 0) * leaseYears;
}

export function calculateLeaseOverage(
	financing: VehicleFinancing,
	mileageUsed: number
): { excessMiles: number; overageCost: number } {
	if (financing.financingType !== 'lease' || !financing.mileageLimit) {
		return { excessMiles: 0, overageCost: 0 };
	}
	const excessMiles = Math.max(0, mileageUsed - leaseTotalMileageAllowance(financing));
	return { excessMiles, overageCost: excessMiles * (financing.excessMileageFee ?? 0) };
}

export function calculateLeaseMetrics(
	financing: VehicleFinancing,
	currentMileage: number | null,
	initialMileage: number | null
): LeaseMetrics | null {
	try {
		if (!financing) {
			if (DEV) console.warn('calculateLeaseMetrics: financing is null or undefined');
			return null;
		}

		if (financing.financingType !== 'lease') {
			return null;
		}

		if (!financing.startDate) {
			if (DEV) console.warn('calculateLeaseMetrics: missing startDate');
			return null;
		}

		const startDate = new Date(financing.startDate);

		if (isNaN(startDate.getTime())) {
			if (DEV) console.warn('calculateLeaseMetrics: invalid startDate');
			return null;
		}

		const endDate = financing.endDate
			? new Date(financing.endDate)
			: addMonthsClamped(startDate, financing.termMonths);

		if (isNaN(endDate.getTime())) {
			if (DEV) console.warn('calculateLeaseMetrics: invalid endDate');
			return null;
		}

		const now = new Date();

		const totalDays = Math.floor((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
		const daysElapsed = Math.floor((now.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
		const daysRemaining = Math.max(0, totalDays - daysElapsed);
		const monthsRemaining = Math.max(0, Math.ceil(daysRemaining / 30));

		const totalMileageAllowance = leaseTotalMileageAllowance(financing);

		let mileageUsed = 0;
		let mileageRemaining = totalMileageAllowance;
		let projectedFinalMileage = currentMileage || 0;
		let projectedExcessMiles = 0;
		let projectedExcessFee = 0;
		let isOverMileage = false;

		const startMileage = initialMileage ?? 0;
		if (currentMileage !== null && financing.mileageLimit) {
			mileageUsed = Math.max(0, currentMileage - startMileage);
			const milesPerDay = daysElapsed > 0 ? mileageUsed / daysElapsed : 0;
			projectedFinalMileage = currentMileage + milesPerDay * daysRemaining;
			const projectedDrivenMiles = Math.max(0, projectedFinalMileage - startMileage);
			projectedExcessMiles = Math.max(0, projectedDrivenMiles - totalMileageAllowance);
			projectedExcessFee = projectedExcessMiles * (financing.excessMileageFee || 0);
			isOverMileage = projectedExcessMiles > 0;
			mileageRemaining = Math.max(0, totalMileageAllowance - mileageUsed);
		}

		return {
			monthsRemaining,
			daysRemaining,
			mileageUsed,
			mileageRemaining,
			projectedFinalMileage,
			projectedExcessMiles,
			projectedExcessFee,
			isOverMileage
		};
	} catch (error) {
		if (DEV) console.error('Error calculating lease metrics:', error);
		return null;
	}
}
