export const FIRST_PICKER_YEAR = 1980;

type Part = 'day' | 'month' | 'year';

export function pickerYears(
	selected: Array<number | undefined> = [],
	today = new Date()
): number[] {
	const years = selected.filter((year): year is number => year !== undefined);
	const first = Math.min(FIRST_PICKER_YEAR, ...years);
	const last = Math.max(today.getFullYear() + 1, ...years);
	return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}

function sampleParts(locale: string): Intl.DateTimeFormatPart[] {
	return new Intl.DateTimeFormat(locale, {
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).formatToParts(new Date(2001, 10, 22));
}

export function dateOrder(locale: string): Part[] {
	const order = sampleParts(locale)
		.map(part => part.type)
		.filter((type): type is Part => type === 'day' || type === 'month' || type === 'year');
	return order.length === 3 ? order : ['month', 'day', 'year'];
}

export function dateEntryHint(locale: string): string {
	const letters: Record<Part, string> = { day: 'dd', month: 'mm', year: 'yyyy' };
	const separator =
		sampleParts(locale)
			.find(part => part.type === 'literal')
			?.value.replace(/[\s\p{Cf}]/gu, '')
			.slice(0, 1) || '/';
	return dateOrder(locale)
		.map(part => letters[part])
		.join(separator);
}

function fullYear(text: string, today: Date): number {
	const year = Number(text);
	if (text.length > 2) return year;
	const pivot = (today.getFullYear() + 1) % 100;
	return year <= pivot ? 2000 + year : 1900 + year;
}

export type DateEntryResult = { value: string } | { error: string };

export function parseDateEntry(text: string, locale: string, today = new Date()): DateEntryResult {
	const hint = dateEntryHint(locale);
	const pieces = text
		.trim()
		.split(/[^\d]+/)
		.filter(Boolean);
	const shape = `Enter a date as ${hint}.`;
	if (pieces.length !== 3 || pieces.some(piece => piece.length > 4)) return { error: shape };
	const order: Part[] = pieces[0]!.length === 4 ? ['year', 'month', 'day'] : dateOrder(locale);
	const parts = Object.fromEntries(order.map((part, index) => [part, pieces[index]!])) as Record<
		Part,
		string
	>;
	if (parts.year.length === 1 || parts.year.length === 3) return { error: shape };
	const year = fullYear(parts.year, today);
	const month = Number(parts.month);
	const day = Number(parts.day);
	const years = pickerYears([], today);
	if (year < years[0]! || year > years.at(-1)!) {
		return { error: `Enter a year from ${years[0]} to ${years.at(-1)}.` };
	}
	const date = new Date(year, month - 1, day);
	if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
		return { error: `That date doesn't exist. Enter a date as ${hint}.` };
	}
	const pad = (value: number) => String(value).padStart(2, '0');
	return { value: `${year}-${pad(month)}-${pad(day)}` };
}
