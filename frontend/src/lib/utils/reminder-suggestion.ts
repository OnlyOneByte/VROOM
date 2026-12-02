import { categoryShortLabel } from '#lib/constants/expense-categories.ts';
import type { DistanceUnit, ExpenseCategory } from '#lib/types/index.ts';

interface ServicePreset {
	matches: (text: string, tags: readonly string[]) => boolean;
	months: number;
	miles?: number;
	kilometers?: number;
}

const has =
	(...words: string[]) =>
	(text: string) =>
		words.some(word => text.includes(word));

const SERVICE_PRESETS: ServicePreset[] = [
	{
		matches: (text, tags) => tags.includes('oil-change') || /\b(oil|lube)\b/.test(text),
		months: 6,
		miles: 5000,
		kilometers: 8000
	},
	{
		matches: text => /\bty?i?res?\b/.test(text) && text.includes('rotat'),
		months: 6,
		miles: 6000,
		kilometers: 10000
	},
	{
		matches: has('air filter', 'cabin filter'),
		months: 12,
		miles: 15000,
		kilometers: 24000
	},
	{ matches: has('brake'), months: 12 },
	{
		matches: has('coolant', 'transmission'),
		months: 24,
		miles: 30000,
		kilometers: 48000
	}
];

const DEFAULT_MONTHS = 12;

export interface LoggedService {
	vehicleId: string;
	category: ExpenseCategory;
	description?: string | undefined;
	tags?: readonly string[] | undefined;
	mileage?: number | undefined;
	date: string;
}

export interface ReminderSuggestion {
	vehicleId: string;
	name: string;
	months: number;
	distance?: number;
	lastOdometer?: number;
	start: string;
}

export function suggestReminder(
	service: LoggedService,
	distanceUnit: DistanceUnit
): ReminderSuggestion | null {
	if (service.category !== 'maintenance' && service.category !== 'regulatory') return null;
	const description = service.description?.trim() ?? '';
	const text = description.toLowerCase();
	const preset =
		service.category === 'maintenance'
			? SERVICE_PRESETS.find(p => p.matches(text, service.tags ?? []))
			: undefined;
	const distance = distanceUnit === 'kilometers' ? preset?.kilometers : preset?.miles;
	const byDistance = distance !== undefined && service.mileage !== undefined;
	return {
		vehicleId: service.vehicleId,
		name: description || categoryShortLabel(service.category),
		months: preset?.months ?? DEFAULT_MONTHS,
		...(byDistance && { distance, lastOdometer: service.mileage }),
		start: service.date.slice(0, 10)
	};
}

export function reminderSuggestionParams(suggestion: ReminderSuggestion): Record<string, string> {
	return {
		vehicleId: suggestion.vehicleId,
		name: suggestion.name,
		everyMonths: String(suggestion.months),
		start: suggestion.start,
		...(suggestion.distance !== undefined &&
			suggestion.lastOdometer !== undefined && {
				everyDistance: String(suggestion.distance),
				lastOdometer: String(suggestion.lastOdometer)
			})
	};
}
