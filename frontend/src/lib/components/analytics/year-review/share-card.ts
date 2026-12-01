import { oklchToHex } from '#lib/theme/oklch-to-hex.ts';
import type { ThemeTokens } from '#lib/theme/theme-types.ts';
import { formatCurrency, formatNumber, formatNumberUpTo } from '#lib/utils/formatters.ts';

export interface YearShareInput {
	year: number;
	soFar: boolean;
	currency: string | null;
	total: number;
	change: number | null;
	expenses: number;
	fills: number;
	biggestMonth: { name: string; value: number } | null;
	categories: { label: string; value: number }[];
	distance: { value: number; unitLabel: string } | null;
	efficiency: { value: number; label: string } | null;
	cars: { count: number; names: string[] };
	cheapest: { name: string; value: number; unitShort: string } | null;
}

export interface ShareOptions {
	showAmounts: boolean;
	showCarNames: boolean;
}

export const DEFAULT_SHARE_OPTIONS: ShareOptions = { showAmounts: true, showCarNames: false };

export interface ShareCardModel {
	heading: string;
	subheading: string;
	hero: { label: string; value: string };
	summary: string[];
	barsTitle: string;
	bars: { label: string; value: string; fraction: number }[];
	stats: { label: string; value: string }[];
}

const MAX_BARS = 4;

const plural = (n: number, one: string, many: string) =>
	`${formatNumber(n, 0)} ${n === 1 ? one : many}`;

function carsLine(input: YearShareInput, options: ShareOptions): string {
	const { count, names } = input.cars;
	if (options.showCarNames && names.length > 0) {
		const others = count - names.length;
		return others > 0
			? `${names.join(', ')} and ${formatNumber(others, 0)} more`
			: names.join(', ');
	}
	return count === 1 ? '1 vehicle' : `${formatNumber(count, 0)} vehicles`;
}

function changeLine(input: YearShareInput): string | null {
	if (input.change == null || Math.round(input.change) === 0) return null;
	const than = input.soFar ? `at the same point in ${input.year - 1}` : `in ${input.year - 1}`;
	const direction = input.change > 0 ? 'more' : 'less';
	return `Spent ${formatNumber(Math.abs(input.change), 0)}% ${direction} than ${than}.`;
}

export function buildShareCard(input: YearShareInput, options: ShareOptions): ShareCardModel {
	const money = (value: number, digits = 0) =>
		formatCurrency(value, input.currency ?? undefined, digits);
	const share = (value: number) =>
		`${formatNumber(input.total > 0 ? (value / input.total) * 100 : 0, 0)}%`;

	const sorted = [...input.categories].filter(c => c.value > 0).sort((a, b) => b.value - a.value);
	const largest = sorted[0]?.value ?? 0;
	const bars = sorted.slice(0, MAX_BARS).map(c => ({
		label: c.label,
		value: options.showAmounts ? money(c.value) : share(c.value),
		fraction: largest > 0 ? c.value / largest : 0
	}));

	const fills = plural(input.fills, 'fill-up or charge', 'fill-ups and charges');
	const expenses = plural(input.expenses, 'expense', 'expenses');
	const summary: string[] = [];
	if (options.showAmounts) {
		summary.push(input.fills > 0 ? `${expenses} and ${fills}.` : `${expenses}.`);
	} else if (input.fills > 0) {
		summary.push(`Including ${fills}.`);
	}
	if (input.biggestMonth) {
		summary.push(
			options.showAmounts
				? `Biggest month: ${input.biggestMonth.name} (${money(input.biggestMonth.value)}).`
				: `Biggest month: ${input.biggestMonth.name}.`
		);
	}
	const change = changeLine(input);
	if (change) summary.push(change);

	const stats: ShareCardModel['stats'] = [];
	if (input.distance) {
		stats.push({
			label: 'Distance',
			value: `${formatNumberUpTo(input.distance.value, 0)} ${input.distance.unitLabel}`
		});
	}
	if (input.efficiency) {
		stats.push({ label: input.efficiency.label, value: formatNumber(input.efficiency.value, 1) });
	}
	if (options.showCarNames && input.cheapest) {
		stats.push({
			label: 'Cheapest to run',
			value: options.showAmounts
				? `${input.cheapest.name} · ${money(input.cheapest.value, 2)}/${input.cheapest.unitShort}`
				: input.cheapest.name
		});
	}

	return {
		heading: `${input.year}${input.soFar ? ' so far' : ' in review'}`,
		subheading: carsLine(input, options),
		hero: options.showAmounts
			? { label: 'Spent on cars', value: money(input.total) }
			: { label: 'Logged', value: plural(input.expenses, 'expense', 'expenses') },
		summary,
		barsTitle: options.showAmounts ? 'Where it went' : 'Where it went, share of spend',
		bars,
		stats
	};
}

export function shareCardText(model: ShareCardModel): string {
	const parts = [
		`${model.heading}, ${model.subheading}.`,
		`${model.hero.label}: ${model.hero.value}.`,
		...model.summary
	];
	if (model.bars.length > 0) {
		parts.push(`${model.barsTitle}: ${model.bars.map(b => `${b.label} ${b.value}`).join(', ')}.`);
	}
	for (const stat of model.stats) parts.push(`${stat.label}: ${stat.value}.`);
	return parts.join(' ');
}

export interface ShareCardColors {
	background: string;
	text: string;
	muted: string;
	bar: string;
	track: string;
}

export function shareCardColors(tokens: ThemeTokens): ShareCardColors {
	const hex = (value: string, fallback: string) => oklchToHex(value) ?? fallback;
	return {
		background: hex(tokens.background, '#ffffff'),
		text: hex(tokens.foreground, '#000000'),
		muted: hex(tokens['muted-foreground'], '#555555'),
		bar: hex(tokens['accent-ink'], '#000000'),
		track: hex(tokens.muted, '#eeeeee')
	};
}

export const CARD_WIDTH = 1080;
export const CARD_HEIGHT = 1350;
const PAD = 88;
const BAR_ROW = 92;
const UI_FONT = '"Hanken Grotesk"';
const FIGURE_FONT = '"Barlow Condensed"';

const WORDMARK_FONT = `700 48px ${FIGURE_FONT}`;
const WORDMARK_TRACKING = 0.3 * 48;

export const SHARE_CARD_FONTS = [
	`700 168px ${FIGURE_FONT}`,
	WORDMARK_FONT,
	`700 52px ${UI_FONT}`,
	`600 36px ${UI_FONT}`,
	`400 34px ${UI_FONT}`
] as const;

export class ShareCardFontError extends Error {
	constructor() {
		super("The card's fonts didn't load, so it wasn't drawn");
		this.name = 'ShareCardFontError';
	}
}

const SHARE_CARD_FAMILIES = ['Hanken Grotesk', 'Barlow Condensed'];

export async function loadShareCardFonts(fonts: FontFaceSet): Promise<void> {
	try {
		await Promise.all(SHARE_CARD_FONTS.map(font => fonts.load(font)));
	} catch {
		throw new ShareCardFontError();
	}
	const loaded = new Set(
		[...fonts].filter(face => face.status === 'loaded').map(face => face.family.replace(/"/g, ''))
	);
	const ready =
		SHARE_CARD_FAMILIES.every(family => loaded.has(family)) &&
		SHARE_CARD_FONTS.every(font => fonts.check(font));
	if (!ready) throw new ShareCardFontError();
}

type CardContext = Pick<
	CanvasRenderingContext2D,
	'fillStyle' | 'font' | 'textBaseline' | 'fillRect' | 'fillText' | 'measureText'
>;

function fit(ctx: CardContext, text: string, width: number): string {
	if (ctx.measureText(text).width <= width) return text;
	const chars = Array.from(text);
	while (chars.length > 1 && ctx.measureText(`${chars.join('')}…`).width > width) chars.pop();
	return `${chars.join('').trimEnd()}…`;
}

function wrap(ctx: CardContext, text: string, width: number): string[] {
	const lines: string[] = [];
	let line = '';
	for (const word of text.split(' ')) {
		const next = line ? `${line} ${word}` : word;
		if (line && ctx.measureText(next).width > width) {
			lines.push(line);
			line = word;
		} else {
			line = next;
		}
	}
	if (line) lines.push(line);
	return lines;
}

function wordmarkWidth(ctx: CardContext): number {
	ctx.font = WORDMARK_FONT;
	const letters = Array.from('VROOM');
	const glyphs = letters.reduce((sum, letter) => sum + ctx.measureText(letter).width, 0);
	return glyphs + WORDMARK_TRACKING * (letters.length - 1);
}

function drawWordmark(ctx: CardContext, colors: ShareCardColors, x: number, y: number): void {
	ctx.font = WORDMARK_FONT;
	let left = x;
	Array.from('VROOM').forEach((letter, i) => {
		ctx.fillStyle = i === 2 ? colors.bar : colors.text;
		ctx.fillText(letter, left, y);
		left += ctx.measureText(letter).width + WORDMARK_TRACKING;
	});
}

export function drawShareCard(
	ctx: CardContext,
	model: ShareCardModel,
	colors: ShareCardColors
): ShareCardModel {
	const inner = CARD_WIDTH - PAD * 2;
	const text = (value: string, font: string, color: string, x: number, y: number, max = inner) => {
		ctx.font = font;
		ctx.fillStyle = color;
		ctx.fillText(fit(ctx, value, max), x, y);
	};
	ctx.textBaseline = 'top';
	ctx.fillStyle = colors.background;
	ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

	let y = PAD;
	const markWidth = wordmarkWidth(ctx);
	drawWordmark(ctx, colors, CARD_WIDTH - PAD - markWidth, y + 2);
	text(model.heading, `700 52px ${UI_FONT}`, colors.text, PAD, y, inner - markWidth - 48);
	y += 72;
	text(model.subheading, `400 34px ${UI_FONT}`, colors.muted, PAD, y);
	y += 96;
	text(model.hero.label, `600 36px ${UI_FONT}`, colors.muted, PAD, y);
	y += 52;
	text(model.hero.value, `700 168px ${FIGURE_FONT}`, colors.text, PAD, y);
	y += 196;

	ctx.font = `400 34px ${UI_FONT}`;
	for (const sentence of model.summary) {
		for (const line of wrap(ctx, sentence, inner)) {
			text(line, `400 34px ${UI_FONT}`, colors.text, PAD, y);
			y += 46;
		}
	}

	const statY = CARD_HEIGHT - PAD - 120;
	const barsTop = y + 100;
	const room = Math.floor((statY - 24 - barsTop) / BAR_ROW);
	const bars = model.bars.slice(0, Math.max(0, room));
	if (bars.length > 0) {
		y += 40;
		text(model.barsTitle, `600 36px ${UI_FONT}`, colors.muted, PAD, y);
		y += 60;
		for (const bar of bars) {
			ctx.font = `600 36px ${UI_FONT}`;
			const valueWidth = ctx.measureText(bar.value).width;
			text(bar.label, `400 34px ${UI_FONT}`, colors.text, PAD, y, inner - valueWidth - 32);
			text(bar.value, `600 36px ${UI_FONT}`, colors.text, CARD_WIDTH - PAD - valueWidth, y);
			y += 50;
			ctx.fillStyle = colors.track;
			ctx.fillRect(PAD, y, inner, 14);
			ctx.fillStyle = colors.bar;
			ctx.fillRect(PAD, y, Math.max(14, inner * bar.fraction), 14);
			y += 42;
		}
	}

	const column = model.stats.length > 0 ? inner / model.stats.length : inner;
	model.stats.forEach((stat, i) => {
		const x = PAD + column * i;
		text(stat.label, `400 34px ${UI_FONT}`, colors.muted, x, statY, column - 24);
		text(stat.value, `600 36px ${UI_FONT}`, colors.text, x, statY + 48, column - 24);
	});
	return { ...model, bars };
}

export async function renderShareCard(
	model: ShareCardModel,
	colors: ShareCardColors,
	doc: Document = document
): Promise<{ blob: Blob; drawn: ShareCardModel }> {
	await loadShareCardFonts(doc.fonts);
	const canvas = doc.createElement('canvas');
	canvas.width = CARD_WIDTH;
	canvas.height = CARD_HEIGHT;
	const ctx = canvas.getContext('2d');
	if (!ctx) throw new Error("This browser can't draw the card");
	const drawn = drawShareCard(ctx, model, colors);
	const blob = await new Promise<Blob>((resolve, reject) =>
		canvas.toBlob(
			result => (result ? resolve(result) : reject(new Error("The card couldn't be saved"))),
			'image/png'
		)
	);
	return { blob, drawn };
}
