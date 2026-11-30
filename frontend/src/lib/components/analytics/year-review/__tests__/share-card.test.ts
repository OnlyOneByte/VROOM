import { describe, expect, it, vi } from 'vitest';
import { oklchToHex } from '#lib/theme/oklch-to-hex.ts';
import { THEME_REGISTRY } from '#lib/theme/theme-registry.ts';
import { formatCurrency } from '#lib/utils/formatters.ts';
import {
	buildShareCard,
	CARD_HEIGHT,
	CARD_WIDTH,
	DEFAULT_SHARE_OPTIONS,
	drawShareCard,
	loadShareCardFonts,
	SHARE_CARD_FONTS,
	ShareCardFontError,
	shareCardColors,
	shareCardText,
	type YearShareInput
} from '../share-card';

const input = (over: Partial<YearShareInput> = {}): YearShareInput => ({
	year: 2025,
	soFar: false,
	currency: 'EUR',
	total: 4200,
	change: -12.4,
	expenses: 96,
	fills: 31,
	biggestMonth: { name: 'March', value: 900 },
	categories: [
		{ label: 'Maintenance', value: 1200 },
		{ label: 'Fuel', value: 2100 },
		{ label: 'Insurance', value: 600 },
		{ label: 'Parking', value: 200 },
		{ label: 'Tolls', value: 100 },
		{ label: 'Cleaning', value: 0 }
	],
	distance: { value: 14321.6, unitLabel: 'km' },
	efficiency: { value: 6.42, label: 'L/100km' },
	cars: { count: 2, names: ['Daily Golf', "Sam's Civic"] },
	cheapest: { name: 'Daily Golf', value: 0.142, unitShort: 'km' },
	...over
});

describe('share card contents', () => {
	it('shows amounts in the user currency and hides car names by default', () => {
		const model = buildShareCard(input(), DEFAULT_SHARE_OPTIONS);

		expect(model.heading).toBe('2025 in review');
		expect(model.subheading).toBe('2 vehicles');
		expect(model.hero.value).toBe(formatCurrency(4200, 'EUR', 0));
		expect(model.summary).toEqual([
			'96 expenses and 31 fill-ups and charges.',
			`Biggest month: March (${formatCurrency(900, 'EUR', 0)}).`,
			'Spent 12% less than in 2024.'
		]);
		expect(model.bars.map(b => b.label)).toEqual(['Fuel', 'Maintenance', 'Insurance', 'Parking']);
		expect(model.bars[0]).toEqual({
			label: 'Fuel',
			value: formatCurrency(2100, 'EUR', 0),
			fraction: 1
		});
		expect(model.stats).toEqual([
			{ label: 'Distance', value: '14,322 km' },
			{ label: 'L/100km', value: '6.4' }
		]);
		expect(JSON.stringify(model)).not.toContain('Golf');
	});

	it('with amounts off, shows no money at all, only shares and counts', () => {
		const model = buildShareCard(input(), { showAmounts: false, showCarNames: true });
		const text = JSON.stringify(model);

		expect(model.hero).toEqual({ label: 'Logged', value: '96 expenses' });
		expect(model.bars[0]?.value).toBe('50%');
		expect(model.summary[0]).toBe('Including 31 fill-ups and charges.');
		expect(model.summary[1]).toBe('Biggest month: March.');
		expect(model.stats.at(-1)).toEqual({ label: 'Cheapest to run', value: 'Daily Golf' });
		expect(text).not.toContain('€');
		expect(text).not.toMatch(/2,100|4,200|900\b/);
	});

	it('says nothing about fill-ups in a year without any', () => {
		const shown = buildShareCard(input({ fills: 0 }), DEFAULT_SHARE_OPTIONS);
		const hidden = buildShareCard(input({ fills: 0 }), { showAmounts: false, showCarNames: false });

		expect(shown.summary[0]).toBe('96 expenses.');
		expect(hidden.summary[0]).toBe('Biggest month: March.');
		expect(JSON.stringify([shown, hidden])).not.toMatch(/fill-up/);
	});

	it('names the cars only when asked', () => {
		const model = buildShareCard(input(), { showAmounts: true, showCarNames: true });

		expect(model.subheading).toBe("Daily Golf, Sam's Civic");
		expect(
			buildShareCard(input({ cars: { count: 3, names: ['Daily Golf'] } }), {
				showAmounts: true,
				showCarNames: true
			}).subheading
		).toBe('Daily Golf and 2 more');
		expect(model.stats.at(-1)?.value).toBe(`Daily Golf · ${formatCurrency(0.142, 'EUR', 2)}/km`);
	});

	it('marks a year still running and compares it with the same point last year', () => {
		const model = buildShareCard(input({ soFar: true, change: 8 }), DEFAULT_SHARE_OPTIONS);

		expect(model.heading).toBe('2025 so far');
		expect(model.summary.at(-1)).toBe('Spent 8% more than at the same point in 2024.');
	});

	it('leaves out what a quiet year does not have', () => {
		const model = buildShareCard(
			input({
				total: 0,
				change: null,
				expenses: 1,
				fills: 1,
				biggestMonth: null,
				categories: [],
				distance: null,
				efficiency: null,
				cars: { count: 1, names: [] }
			}),
			DEFAULT_SHARE_OPTIONS
		);

		expect(model.subheading).toBe('1 vehicle');
		expect(model.summary).toEqual(['1 expense and 1 fill-up or charge.']);
		expect(model.bars).toEqual([]);
		expect(model.stats).toEqual([]);
	});
});

describe('share card text alternative', () => {
	it('lists the same numbers the card shows', () => {
		const model = buildShareCard(input(), DEFAULT_SHARE_OPTIONS);
		const alt = shareCardText(model);

		for (const value of [
			model.heading,
			model.subheading,
			model.hero.value,
			...model.summary,
			...model.bars.flatMap(b => [b.label, b.value]),
			...model.stats.flatMap(s => [s.label, s.value])
		]) {
			expect(alt).toContain(value);
		}
	});
});

function hexLuminance(hex: string): number {
	const channel = (i: number) => {
		const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
	const [hi, lo] = [hexLuminance(a), hexLuminance(b)].sort((x, y) => y - x);
	return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

describe('share card colours', () => {
	const variants = Object.values(THEME_REGISTRY).flatMap(theme =>
		(['light', 'dark'] as const).map(mode => ({ name: `${theme.id} ${mode}`, tokens: theme[mode] }))
	);

	it.each(variants)('$name: text meets AA contrast and bars stand out', ({ tokens }) => {
		const colors = shareCardColors(tokens);

		expect(contrast(colors.text, colors.background)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(colors.muted, colors.background)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(colors.bar, colors.background)).toBeGreaterThanOrEqual(3);
		expect(contrast(colors.bar, colors.track)).toBeGreaterThanOrEqual(3);
	});

	it.each(variants)('$name: the bars take the accent colour', ({ tokens }) => {
		expect(shareCardColors(tokens).bar).toBe(oklchToHex(tokens['accent-ink']));
		expect(shareCardColors(tokens).bar).not.toBe(shareCardColors(tokens).text);
	});

	it('covers every accent in both modes', () => {
		expect(variants.length).toBe(Object.keys(THEME_REGISTRY).length * 2);
		expect(variants.length).toBeGreaterThanOrEqual(8);
	});
});

function fakeContext() {
	const calls: { text: string; font: string; color: string; x: number; y: number }[] = [];
	const ctx = {
		fillStyle: '',
		font: '',
		textBaseline: 'alphabetic',
		fillRect: vi.fn(),
		fillText(text: string, x: number, y: number) {
			calls.push({ text, font: this.font, color: String(this.fillStyle), x, y });
		},
		measureText(text: string) {
			const size = Number(/(\d+)px/.exec(this.font)?.[1] ?? 10);
			return { width: text.length * size * 0.55 } as TextMetrics;
		}
	};
	return { ctx, calls };
}

describe('drawing the card', () => {
	const colors = shareCardColors(THEME_REGISTRY['default']!.light);

	it('draws every line of the card inside it, in the loaded fonts only', () => {
		const model = buildShareCard(input(), { showAmounts: true, showCarNames: true });
		const { ctx, calls } = fakeContext();

		drawShareCard(ctx as unknown as CanvasRenderingContext2D, model, colors);

		const drawn = calls.map(c => c.text).join(' | ');
		expect(drawn).toContain(model.hero.value);
		expect(drawn).toContain(model.bars[3]!.label);
		expect(drawn).not.toContain('VROOM');
		for (const call of calls) {
			ctx.font = call.font;
			expect(call.x).toBeGreaterThanOrEqual(0);
			expect(call.x + ctx.measureText(call.text).width).toBeLessThanOrEqual(CARD_WIDTH);
			expect(call.y).toBeLessThan(CARD_HEIGHT);
			expect(SHARE_CARD_FONTS as readonly string[]).toContain(call.font);
			expect([colors.text, colors.muted, colors.bar]).toContain(call.color);
		}
	});

	it('signs the card with the app wordmark: spaced figure letters with the accent O', () => {
		const model = buildShareCard(input(), DEFAULT_SHARE_OPTIONS);
		const { ctx, calls } = fakeContext();

		drawShareCard(ctx as unknown as CanvasRenderingContext2D, model, colors);

		const mark = calls.slice(0, 5);
		expect(mark.map(c => c.text).join('')).toBe('VROOM');
		expect(new Set(mark.map(c => c.font))).toEqual(new Set(['700 48px "Barlow Condensed"']));
		expect(mark.map(c => c.color)).toEqual([
			colors.text,
			colors.text,
			colors.bar,
			colors.text,
			colors.text
		]);
		ctx.font = mark[0]!.font;
		const gaps = mark
			.slice(1)
			.map((c, i) => c.x - mark[i]!.x - ctx.measureText(mark[i]!.text).width);
		for (const gap of gaps) expect(gap).toBeCloseTo(14.4);
		expect(calls.some(c => c.text === 'VROOM')).toBe(false);
	});

	it('signs the top-right corner, clear of the heading and away from the stats', () => {
		const model = buildShareCard(input({ year: 2025 }), {
			...DEFAULT_SHARE_OPTIONS,
			showCarNames: true
		});
		const { ctx, calls } = fakeContext();

		drawShareCard(ctx as unknown as CanvasRenderingContext2D, model, colors);

		const mark = calls.slice(0, 5);
		const last = mark.at(-1)!;
		ctx.font = last.font;
		expect(last.x + ctx.measureText(last.text).width).toBeCloseTo(CARD_WIDTH - 88);
		const heading = calls[5]!;
		expect(heading.text).toContain('2025');
		ctx.font = heading.font;
		expect(heading.x + ctx.measureText(heading.text).width).toBeLessThanOrEqual(mark[0]!.x - 32);
		const stats = calls.slice(5).filter(c => c.y > CARD_HEIGHT - 300);
		expect(stats.length).toBeGreaterThan(0);
		expect(mark.every(c => c.y < 200)).toBe(true);
	});

	it('shortens a label too long for its row rather than running off the card', () => {
		const long = 'A remarkably long custom category name that keeps going and going';
		const model = buildShareCard(
			input({ categories: [{ label: long, value: 100 }] }),
			DEFAULT_SHARE_OPTIONS
		);
		const { ctx, calls } = fakeContext();

		drawShareCard(ctx as unknown as CanvasRenderingContext2D, model, colors);

		const label = calls.find(c => c.text.startsWith('A remarkably'));
		expect(label?.text.endsWith('…')).toBe(true);
		expect(label?.text.length).toBeLessThan(long.length);
	});

	it('when the summary runs long, drops bars that would reach the stats, and says which it drew', () => {
		const month = 'a month with a very long name that wraps the line over and over again';
		const model = buildShareCard(
			input({ biggestMonth: { name: month, value: 900 }, soFar: true }),
			{ showAmounts: true, showCarNames: true }
		);
		const { ctx, calls } = fakeContext();

		const drawn = drawShareCard(ctx as unknown as CanvasRenderingContext2D, model, colors);

		const statsTop = Math.min(...calls.filter(c => c.text === 'Distance').map(c => c.y));
		const barRects = ctx.fillRect.mock.calls.slice(1).map(c => Number(c[1]) + Number(c[3]));
		expect(drawn.bars.length).toBeLessThan(model.bars.length);
		expect(Math.max(...barRects)).toBeLessThan(statsTop);
		const dropped = model.bars.at(-1)!;
		expect(calls.some(c => c.text === dropped.label)).toBe(false);
		expect(shareCardText(drawn)).not.toContain(dropped.label);
	});

	it('cuts text between characters, never through an emoji', () => {
		const model = buildShareCard(
			input({ categories: [{ label: `${'🚗'.repeat(40)}`, value: 100 }] }),
			DEFAULT_SHARE_OPTIONS
		);
		const { ctx, calls } = fakeContext();

		drawShareCard(ctx as unknown as CanvasRenderingContext2D, model, colors);

		const label = calls.find(c => c.text.startsWith('🚗'))!.text;
		expect(label.endsWith('…')).toBe(true);
		expect(Array.from(label.slice(0, -1)).every(ch => ch === '🚗')).toBe(true);
	});
});

function fakeFonts(
	over: {
		load?: (font: string) => Promise<unknown>;
		check?: () => boolean;
		families?: string[];
		quoted?: boolean;
	} = {}
) {
	const faces = (over.families ?? ['Hanken Grotesk', 'Barlow Condensed']).map(family => ({
		family: over.quoted === false ? family : `"${family}"`,
		status: 'loaded'
	}));
	return {
		load: vi.fn(over.load ?? (async (_font: string) => [])),
		check: vi.fn(over.check ?? (() => true)),
		[Symbol.iterator]: () => faces[Symbol.iterator]()
	};
}

describe('loading the card fonts', () => {
	it('loads every font the card uses before it is drawn', async () => {
		const fonts = fakeFonts();

		await loadShareCardFonts(fonts as unknown as FontFaceSet);

		expect(fonts.load.mock.calls.map(c => c[0])).toEqual([...SHARE_CARD_FONTS]);
	});

	it('accepts family names whether the browser reports them quoted or not', async () => {
		await expect(
			loadShareCardFonts(fakeFonts({ quoted: false }) as unknown as FontFaceSet)
		).resolves.toBeUndefined();
	});

	it('refuses to draw when a font did not load, rather than use a fallback', async () => {
		const fonts = fakeFonts({ check: () => false });

		await expect(loadShareCardFonts(fonts as unknown as FontFaceSet)).rejects.toBeInstanceOf(
			ShareCardFontError
		);
	});

	it('refuses when a font fails to load', async () => {
		const fonts = fakeFonts({ load: async () => Promise.reject(new Error('network')) });

		await expect(loadShareCardFonts(fonts as unknown as FontFaceSet)).rejects.toBeInstanceOf(
			ShareCardFontError
		);
	});

	it('refuses when a card font is not declared at all, even though check() then says yes', async () => {
		const fonts = fakeFonts({ families: ['Hanken Grotesk'] });

		await expect(loadShareCardFonts(fonts as unknown as FontFaceSet)).rejects.toBeInstanceOf(
			ShareCardFontError
		);
	});
});
