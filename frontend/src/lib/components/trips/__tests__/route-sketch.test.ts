import { describe, expect, test } from 'vitest';
import { routeSketch } from '../route-sketch.ts';

const at = (latE6: number, lngE6: number, kind?: string) => ({ latE6, lngE6, kind });

describe('routeSketch', () => {
	test('needs two different points', () => {
		expect(routeSketch([], 100, 100)).toBeNull();
		expect(routeSketch([at(1, 1)], 100, 100)).toBeNull();
		expect(routeSketch([at(1, 1), at(1, 1)], 100, 100)).toBeNull();
	});

	test('fits the path inside the padding with north up', () => {
		const sketch = routeSketch([at(0, 0), at(1000, 0)], 100, 100, 10);
		expect(sketch?.start).toEqual({ x: 50, y: 90 });
		expect(sketch?.end).toEqual({ x: 50, y: 10 });
	});

	test('keeps the shape: east-west spans shrink with latitude', () => {
		const sketch = routeSketch(
			[at(60_000_000, 0), at(60_000_000, 2000), at(60_001_000, 2000)],
			200,
			200,
			0
		);
		const width = (sketch?.end.x ?? 0) - (sketch?.start.x ?? 0);
		const height = (sketch?.start.y ?? 0) - (sketch?.end.y ?? 0);
		expect(width / height).toBeCloseTo(1, 1);
	});

	test('draws the leg into a resumed point dashed, one path per run', () => {
		const sketch = routeSketch(
			[at(0, 0), at(0, 10), at(0, 20, 'resume'), at(0, 30), at(0, 40)],
			100,
			100,
			0
		);
		expect(sketch?.segments.map(s => [s.dashed, s.d.split('L').length - 1])).toEqual([
			[false, 1],
			[true, 1],
			[false, 2]
		]);
	});

	test('a resume at the spot where recording stopped leaves the next, live leg solid', () => {
		const sketch = routeSketch([at(0, 0), at(0, 10), at(0, 10, 'resume'), at(0, 20)], 100, 100, 0);
		expect(sketch?.segments).toEqual([{ d: 'M0 50 L50 50 L100 50', dashed: false }]);
	});

	test('a route across the 180° meridian is drawn as the short way round', () => {
		const across = routeSketch(
			[at(0, 179_999_000), at(0, -179_999_000), at(1000, -179_998_000)],
			100,
			100,
			0
		);
		const shifted = routeSketch([at(0, -1000), at(0, 1000), at(1000, 2000)], 100, 100, 0);
		expect(across).toEqual(shifted);
	});

	test('drops repeated points so a parked car is one dot', () => {
		const sketch = routeSketch([at(0, 0), at(0, 0), at(0, 10)], 100, 100, 0);
		expect(sketch?.segments).toEqual([{ d: 'M0 50 L100 50', dashed: false }]);
	});

	test('treats +180° and -180° as the same spot', () => {
		const sketch = routeSketch(
			[at(0, 179_999_000), at(0, 180_000_000), at(0, -180_000_000, 'resume'), at(0, -179_999_000)],
			100,
			100,
			0
		);
		expect(sketch?.segments).toEqual([{ d: 'M0 50 L50 50 L100 50', dashed: false }]);
	});
});
