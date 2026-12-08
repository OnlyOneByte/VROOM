import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	clearedKey,
	clearedSinceFormOpened,
	locationsClearedSince,
	markLocationsCleared
} from '../location-cleared.ts';
import { REUSE_FIX_MS } from '../position.ts';

const T0 = new Date('2026-03-01T10:00:00Z').getTime();

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(T0);
	localStorage.clear();
});

afterEach(() => {
	vi.useRealTimers();
	localStorage.clear();
});

describe('the record of a location delete', () => {
	test('is kept per account and says whether place names went too', () => {
		markLocationsCleared('u1', true);
		expect(locationsClearedSince('u1', T0, { ownTab: true })).toEqual({ labels: true });
		expect(locationsClearedSince('u2', T0, { ownTab: true })).toBeNull();
		markLocationsCleared('u1', false);
		expect(locationsClearedSince('u1', T0, { ownTab: true })).toEqual({ labels: false });
	});

	test('a delete before the given time does not count', () => {
		markLocationsCleared('u1', true);
		expect(locationsClearedSince('u1', T0 + 1, { ownTab: true })).toBeNull();
	});

	test("by default this tab's own delete is left out, and another tab's counts", () => {
		markLocationsCleared('u1', true);
		expect(locationsClearedSince('u1', T0)).toBeNull();
		localStorage.setItem(clearedKey('u1'), JSON.stringify({ at: T0, labels: true, tab: 'other' }));
		expect(locationsClearedSince('u1', T0)).toEqual({ labels: true });
	});

	test('a form counts a delete up to the reuse age of a location before it opened', () => {
		markLocationsCleared('u1', false);
		expect(clearedSinceFormOpened('u1', T0 + REUSE_FIX_MS)).toEqual({ labels: false });
		expect(clearedSinceFormOpened('u1', T0 + REUSE_FIX_MS + 1)).toBeNull();
	});

	test('no account or a damaged record counts as no delete', () => {
		markLocationsCleared('u1', true);
		expect(clearedSinceFormOpened(undefined, T0)).toBeNull();
		localStorage.setItem(clearedKey('u1'), '{');
		expect(clearedSinceFormOpened('u1', T0)).toBeNull();
	});
});
