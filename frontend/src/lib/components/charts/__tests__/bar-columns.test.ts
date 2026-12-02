import { describe, expect, test } from 'vitest';
import { columnWidth, COLUMN_WIDTH, stackSegments } from '../bar-columns.ts';

describe('columnWidth', () => {
	test('a band with room gets the 12 px column', () => {
		expect(columnWidth(40, false)).toBe(COLUMN_WIDTH);
		expect(columnWidth(12, false)).toBe(COLUMN_WIDTH);
	});

	test('a band narrower than 12 px keeps its own width, so columns never overlap', () => {
		expect(columnWidth(8, false)).toBeUndefined();
	});

	test('grouped bars keep their sub-band widths', () => {
		expect(columnWidth(80, true)).toBeUndefined();
	});

	test('before the scale exists there is no fixed width', () => {
		expect(columnWidth(undefined, false)).toBeUndefined();
	});
});

describe('stackSegments', () => {
	const xScale = (v: unknown) => ({ a: 0, b: 20 })[v as 'a' | 'b'];
	const yScale = (v: number) => 100 - v;
	const geometry = (data: Record<string, unknown>[]) =>
		stackSegments({
			data,
			keys: ['fuel', 'upkeep'],
			x: 'month',
			xScale,
			yScale,
			bandwidth: 16,
			width: 12,
			radius: 6
		});

	test('each series sits on the ones below it, centred in its band', () => {
		const [fuel, upkeep] = geometry([{ month: 'b', fuel: 30, upkeep: 10 }]);
		expect(fuel?.[0]).toMatchObject({ x: 22, y: 70, width: 12, height: 30 });
		expect(upkeep?.[0]).toMatchObject({ x: 22, y: 60, width: 12, height: 10 });
	});

	test('only the top segment with a value gets the rounded top', () => {
		const [fuel, upkeep] = geometry([
			{ month: 'a', fuel: 30, upkeep: 10 },
			{ month: 'b', fuel: 30, upkeep: 0 }
		]);
		expect(fuel?.map(s => Boolean(s.path))).toEqual([false, true]);
		expect(upkeep?.map(s => s.row)).toEqual([0]);
		expect(upkeep?.[0]?.path).toBe('M2,70v-4a6,6 0 0 1 6,-6h0a6,6 0 0 1 6,6v4z');
	});

	test('the corner radius never exceeds a short segment', () => {
		const [fuel] = geometry([{ month: 'a', fuel: 2, upkeep: 0 }]);
		expect(fuel?.[0]?.path).toBe('M2,100v0a2,2 0 0 1 2,-2h8a2,2 0 0 1 2,2v0z');
	});
});
