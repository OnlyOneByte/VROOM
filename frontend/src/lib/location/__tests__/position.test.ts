import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { currentFix } from '../position.ts';

type Success = (position: { coords: Partial<GeolocationCoordinates> }) => void;

const getCurrentPosition = vi.fn((ok: Success, _fail: () => void, _options: object) =>
	ok({ coords: { latitude: 1.5, longitude: 2.5, accuracy: 8 } })
);

beforeEach(() => {
	getCurrentPosition.mockClear();
	vi.stubGlobal('navigator', { ...navigator, geolocation: { getCurrentPosition } });
});

afterEach(() => vi.unstubAllGlobals());

describe('currentFix', () => {
	test('reuses a recent fix by default', async () => {
		await expect(currentFix({ demo: false })).resolves.toEqual({
			latE6: 1_500_000,
			lngE6: 2_500_000,
			accuracyM: 8
		});
		expect(getCurrentPosition.mock.calls[0]?.[2]).toMatchObject({ maximumAge: 60_000 });
	});

	test('a caller can ask for a fresher fix', async () => {
		await currentFix({ demo: false, maxAgeMs: 10_000 });
		expect(getCurrentPosition.mock.calls[0]?.[2]).toMatchObject({ maximumAge: 10_000 });
	});
});
