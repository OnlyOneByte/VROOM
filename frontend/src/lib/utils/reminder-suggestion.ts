import { categoryShortLabel } from '#lib/constants/expense-categories.ts';
import type { DistanceUnit, ExpenseCategory } from '#lib/types/index.ts';

interface ServicePreset {
	tag?: string;
	pattern?: RegExp;
	weakPattern?: RegExp;
	months: number;
	miles?: number;
	kilometers?: number;
}

const SERVICE_VERB = '(flush\\w*|chang\\w*|replac\\w*|servic\\w*)';
const COOLANT_PART =
	'(hoses?|reservoirs?|caps?|tanks?|pumps?|sensors?|leak\\w*|temp\\w*|thermostats?|expansion|overflow|bottles?|level|light)';
const NOT_A_PART = `(?!( (?!(and|with|plus)\\b)\\w+)? ${COOLANT_PART}\\b)`;

const REPAIR_WORDS =
	/\b(leak\w*|repair\w*|sensor|gasket|housing|pressure|hose|reservoir|cap|pump|light|top(ped|ping)? ?up)\b/;

const SERVICE_PRESETS: ServicePreset[] = [
	{
		tag: 'oil-change',
		pattern: /(?<!(transmission|gearbox) )\boil (change|service)\b|\boil (and|&) filter\b|\blube\b/,
		weakPattern: /\boil filter\b|\b(engine|synthetic) oil\b/,
		months: 6,
		miles: 5000,
		kilometers: 8000
	},
	{
		pattern: new RegExp(
			`\\b(transmission|gearbox) (fluid|oil|flush|service)\\b|\\bcoolant ${SERVICE_VERB}\\b${NOT_A_PART}|\\b${SERVICE_VERB} (the )?coolant\\b${NOT_A_PART}`
		),
		months: 24,
		miles: 30000,
		kilometers: 48000
	},
	{
		tag: 'tire-rotation',
		pattern: /\b(tire|tyre)s? rotation\b|\brotat\w* (the )?(tire|tyre)s?\b/,
		months: 6,
		miles: 6000,
		kilometers: 10000
	},
	{ pattern: /\b(air|cabin) filter\b/, months: 12, miles: 15000, kilometers: 24000 },
	{ pattern: /\bbrakes?\b/, months: 12 }
];

const DEFAULT_MONTHS = 12;
export const REMINDER_NAME_MAX = 100;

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

function presetFor(text: string, tags: readonly string[]): ServicePreset | undefined {
	return (
		SERVICE_PRESETS.find(p => p.tag !== undefined && tags.includes(p.tag)) ??
		SERVICE_PRESETS.find(p => p.pattern?.test(text)) ??
		(REPAIR_WORDS.test(text) ? undefined : SERVICE_PRESETS.find(p => p.weakPattern?.test(text)))
	);
}

export function daysInMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addMonths(isoDate: string, months: number): string {
	const [year = 0, month = 1, day = 1] = isoDate.slice(0, 10).split('-').map(Number);
	const index = year * 12 + (month - 1) + months;
	const toYear = Math.floor(index / 12);
	const toMonth = (index % 12) + 1;
	const toDay = Math.min(day, daysInMonth(toYear, toMonth));
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${toYear}-${pad(toMonth)}-${pad(toDay)}`;
}

export function suggestReminder(
	service: LoggedService,
	distanceUnit: DistanceUnit
): ReminderSuggestion | null {
	if (service.category !== 'maintenance' && service.category !== 'regulatory') return null;
	const description = service.description?.trim() ?? '';
	const preset =
		service.category === 'maintenance'
			? presetFor(description.toLowerCase(), service.tags ?? [])
			: undefined;
	const months = preset?.months ?? DEFAULT_MONTHS;
	const distance = distanceUnit === 'kilometers' ? preset?.kilometers : preset?.miles;
	const byDistance = distance !== undefined && service.mileage !== undefined;
	return {
		vehicleId: service.vehicleId,
		name: (description || categoryShortLabel(service.category)).slice(0, REMINDER_NAME_MAX),
		months,
		...(byDistance && { distance, lastOdometer: service.mileage }),
		start: addMonths(service.date, months)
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
