export const MS_PER_DAY = 86_400_000;

export const DAYS_PER_YEAR = 365;

export interface CivilDay {
	year: number;
	month: number;
	day: number;
}

export function civilDay(value: string | Date): CivilDay {
	const bare = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
	if (bare) return { year: Number(bare[1]), month: Number(bare[2]) - 1, day: Number(bare[3]) };
	const date = new Date(value);
	return { year: date.getFullYear(), month: date.getMonth(), day: date.getDate() };
}

export function dayNumber({ year, month, day }: CivilDay): number {
	return Date.UTC(year, month, day) / MS_PER_DAY;
}

export function monthsAfter({ year, month, day }: CivilDay, months: number): number {
	const lastDay = new Date(Date.UTC(year, month + months + 1, 0)).getUTCDate();
	return Date.UTC(year, month + months, Math.min(day, lastDay)) / MS_PER_DAY;
}

export function addMonthsClamped(date: Date, months: number): Date {
	const result = new Date(date);
	const targetDay = result.getDate();
	result.setMonth(result.getMonth() + months);
	if (result.getDate() !== targetDay) {
		result.setDate(0);
	}
	return result;
}
