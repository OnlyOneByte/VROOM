import { describe, expect, test } from 'vitest';
import type { CheckinPoint } from '#lib/services/active-trip-api.ts';
import { cadenceOf, DEFAULT_CHECKIN_SETTINGS, dueForCheckin, lastKept } from '../auto-checkin.ts';

const START = Date.UTC(2026, 11, 1, 9, 0);
const BASE = { latE6: 10_000_000, lngE6: 20_000_000 };
const fix = (dLatE6: number, accuracyM: number | null = 10) => ({
	latE6: BASE.latE6 + dLatE6,
	lngE6: BASE.lngE6,
	accuracyM
});
const last = { at: START, point: BASE };
const minutes = (n: number) => START + n * 60_000;

describe('dueForCheckin', () => {
	test('keeps the first good fix of a trip with no points', () => {
		expect(dueForCheckin(fix(0), START, null, DEFAULT_CHECKIN_SETTINGS)).toBe(true);
	});

	test('waits for the interval or the distance, whichever comes first', () => {
		expect(dueForCheckin(fix(100), minutes(4), last, DEFAULT_CHECKIN_SETTINGS)).toBe(false);
		expect(dueForCheckin(fix(100), minutes(5), last, DEFAULT_CHECKIN_SETTINGS)).toBe(true);
		expect(dueForCheckin(fix(9_000), minutes(1), last, DEFAULT_CHECKIN_SETTINGS)).toBe(true);
		expect(dueForCheckin(fix(8_900), minutes(1), last, DEFAULT_CHECKIN_SETTINGS)).toBe(false);
	});

	test('follows the account’s cadence', () => {
		const cadence = { intervalMin: 15, distanceM: 5000, wakeLock: false };
		expect(dueForCheckin(fix(9_000), minutes(10), last, cadence)).toBe(false);
		expect(dueForCheckin(fix(9_000), minutes(15), last, cadence)).toBe(true);
	});

	test('never keeps a fix less accurate than 100 m, or one with no accuracy', () => {
		expect(dueForCheckin(fix(0, 100), START, null, DEFAULT_CHECKIN_SETTINGS)).toBe(true);
		expect(dueForCheckin(fix(0, 101), START, null, DEFAULT_CHECKIN_SETTINGS)).toBe(false);
		expect(dueForCheckin(fix(0, null), minutes(30), last, DEFAULT_CHECKIN_SETTINGS)).toBe(false);
	});
});

describe('lastKept', () => {
	const point = (id: string, minute: number, latE6: number): CheckinPoint => ({
		clientId: id,
		recordedAt: new Date(minutes(minute)).toISOString(),
		latE6,
		lngE6: BASE.lngE6,
		kind: 'auto'
	});

	test('is the latest point, at its unrounded position when known', () => {
		const points = [point('a', 0, 1), point('c', 9, 3), point('b', 4, 2)];
		expect(lastKept(points, new Map())).toEqual({ at: minutes(9), point: points[1] });
		const exact = new Map([['c', { latE6: 33, lngE6: 44 }]]);
		expect(lastKept(points, exact)).toEqual({ at: minutes(9), point: { latE6: 33, lngE6: 44 } });
	});

	test('is null with no points', () => {
		expect(lastKept([], new Map())).toBeNull();
	});
});

test('cadenceOf fills in what the account has not saved', () => {
	expect(cadenceOf(undefined)).toEqual(DEFAULT_CHECKIN_SETTINGS);
	expect(cadenceOf({ intervalMin: 10 })).toEqual({ ...DEFAULT_CHECKIN_SETTINGS, intervalMin: 10 });
});
