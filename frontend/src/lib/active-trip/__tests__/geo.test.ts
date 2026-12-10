import { describe, expect, it } from 'vitest';
import { haversineM, metresIn, pathLengthM } from '../geo.ts';

describe('trip distance', () => {
	it('measures one degree of latitude as about 111 km', () => {
		const metres = haversineM({ latE6: 0, lngE6: 0 }, { latE6: 1_000_000, lngE6: 0 });
		expect(metres).toBeGreaterThan(111_000);
		expect(metres).toBeLessThan(111_400);
	});

	it('sums the segments of a path and is zero for one point', () => {
		const a = { latE6: 47_600_000, lngE6: -122_300_000 };
		const b = { latE6: 47_610_000, lngE6: -122_300_000 };
		const c = { latE6: 47_610_000, lngE6: -122_290_000 };
		expect(pathLengthM([a])).toBe(0);
		expect(pathLengthM([a, b, c])).toBe(Math.round(haversineM(a, b) + haversineM(b, c)));
	});

	it('converts metres to the trip unit', () => {
		expect(metresIn(1609.344, 'miles')).toBeCloseTo(1);
		expect(metresIn(2500, 'kilometers')).toBe(2.5);
	});
});
