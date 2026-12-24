import type { VehicleFinancing } from '#lib/types/index.ts';
import { addMonthsClamped, civilDay, MS_PER_DAY, type CivilDay } from './financing-days';

const DEV = import.meta.env.DEV;

export function calculatePaymentDate(
	startDate: Date,
	paymentNumber: number,
	frequency: string
): Date {
	try {
		const date = new Date(startDate);

		if (isNaN(date.getTime())) {
			if (DEV) console.warn('calculatePaymentDate: invalid startDate, using current date');
			return new Date();
		}

		switch (frequency) {
			case 'monthly':
				return addMonthsClamped(date, paymentNumber);
			case 'bi-weekly':
				date.setDate(date.getDate() + paymentNumber * 14);
				break;
			case 'weekly':
				date.setDate(date.getDate() + paymentNumber * 7);
				break;
			default:
				return addMonthsClamped(date, paymentNumber);
		}

		return date;
	} catch (error) {
		if (DEV) console.error('Error calculating payment date:', error);
		return new Date();
	}
}

export function calendarDay(date: Date): number {
	return Math.round(
		Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / (1000 * 60 * 60 * 24)
	);
}

function firstDueDay(financing: VehicleFinancing): CivilDay | null {
	if (financing.interestMethod !== 'daily_simple' || !financing.firstPaymentDate) return null;
	const first = civilDay(financing.firstPaymentDate);
	return Number.isNaN(first.year) ? null : first;
}

function isCalendarDay({ year, month, day }: CivilDay): boolean {
	const date = new Date(Date.UTC(year, month, day));
	return (
		date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day
	);
}

const CALENDAR_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/;

function suppliesCalendarDate(value: string): boolean {
	const prefix = CALENDAR_DATE_PREFIX.exec(value);
	return (
		prefix !== null &&
		isCalendarDay({
			year: Number(prefix[1]),
			month: Number(prefix[2]) - 1,
			day: Number(prefix[3])
		})
	);
}

function firstPeriodicDueDay(financing: VehicleFinancing): CivilDay | null {
	if (!financing.firstPaymentDate || !suppliesCalendarDate(financing.firstPaymentDate)) return null;
	const first = civilDay(financing.firstPaymentDate);
	return isCalendarDay(first) ? first : null;
}

export function hasInvalidFirstDueDate(financing: VehicleFinancing): boolean {
	return Boolean(financing.firstPaymentDate) && firstPeriodicDueDay(financing) === null;
}

export function scheduledDueDate(financing: VehicleFinancing, start: Date, index: number): Date {
	switch (financing.paymentFrequency) {
		case 'bi-weekly':
		case 'weekly': {
			const step = financing.paymentFrequency === 'weekly' ? 7 : 14;
			const due = new Date(start);
			const first = firstPeriodicDueDay(financing);
			if (first) due.setFullYear(first.year, first.month, first.day + (index - 1) * step);
			else due.setDate(due.getDate() + index * step);
			return due;
		}
		default: {
			const first = firstDueDay(financing);
			const anchorDay = first?.day ?? financing.paymentDayOfMonth ?? start.getDate();
			const due = new Date(start);
			if (first) due.setFullYear(first.year, first.month + index - 1, 1);
			else {
				due.setDate(1);
				due.setMonth(due.getMonth() + index);
			}
			const daysInMonth = new Date(due.getFullYear(), due.getMonth() + 1, 0).getDate();
			due.setDate(Math.min(anchorDay, daysInMonth));
			return due;
		}
	}
}

export function lastDueIndex(financing: VehicleFinancing, start: Date, now: Date): number {
	const periodDays =
		financing.paymentFrequency === 'weekly'
			? 7
			: financing.paymentFrequency === 'bi-weekly'
				? 14
				: 365.25 / 12;
	let index = Math.max(
		1,
		Math.floor((now.getTime() - start.getTime()) / (periodDays * MS_PER_DAY))
	);
	while (index > 1 && scheduledDueDate(financing, start, index) > now) index--;
	while (scheduledDueDate(financing, start, index + 1) <= now) index++;
	return index;
}

export interface NextPaymentBasis {
	lastPaymentDate?: Date;
	assumeLastDuePaid?: boolean;
}

export function dueDateOfLastRemainingPayment(
	financing: VehicleFinancing,
	paymentsRemaining: number,
	nextPayment: NextPaymentBasis
): Date {
	const start = new Date(financing.startDate);
	if (isNaN(start.getTime())) {
		return calculatePaymentDate(new Date(), paymentsRemaining, financing.paymentFrequency);
	}
	const nextIndex = nextDueIndex(financing, start, nextPayment);
	return scheduledDueDate(financing, start, nextIndex + paymentsRemaining - 1);
}

function nextDueIndex(
	financing: VehicleFinancing,
	start: Date,
	nextPayment: NextPaymentBasis
): number {
	const nextDue = calculateNextPaymentDate(
		financing,
		nextPayment.lastPaymentDate,
		nextPayment.assumeLastDuePaid
	);
	return lastDueIndex(financing, start, nextDue);
}

export function firstUpcomingDueIndex(
	financing: VehicleFinancing,
	start: Date,
	nextPayment: NextPaymentBasis
): number {
	const today = calendarDay(new Date());
	let index = nextDueIndex(financing, start, nextPayment);
	while (calendarDay(scheduledDueDate(financing, start, index)) < today) index++;
	return index;
}

export function calculateNextPaymentDate(
	financing: VehicleFinancing,
	lastPaymentDate?: Date,
	assumeLastDuePaid = false
): Date {
	try {
		if (!financing || !financing.startDate) {
			if (DEV) console.warn('calculateNextPaymentDate: invalid financing data');
			return new Date();
		}

		const start = new Date(financing.startDate);
		const now = new Date();

		if (isNaN(start.getTime())) {
			if (DEV) console.warn('calculateNextPaymentDate: invalid start date');
			return new Date();
		}

		const index = lastDueIndex(financing, start, now);
		const lastDue = scheduledDueDate(financing, start, index);
		if (lastDue > now) return lastDue;

		if (assumeLastDuePaid) return scheduledDueDate(financing, start, index + 1);
		if (lastPaymentDate === undefined) return lastDue;

		const paidDay = calendarDay(lastPaymentDate);
		let paidIndex = 1;
		let paidDistance = Math.abs(calendarDay(scheduledDueDate(financing, start, 1)) - paidDay);
		for (let candidate = 2; candidate <= index + 1; candidate++) {
			const distance = Math.abs(
				calendarDay(scheduledDueDate(financing, start, candidate)) - paidDay
			);
			if (distance < paidDistance) {
				paidIndex = candidate;
				paidDistance = distance;
			}
		}
		return scheduledDueDate(financing, start, paidIndex + 1);
	} catch (error) {
		if (DEV) console.error('Error calculating next payment date:', error);
		return new Date();
	}
}
