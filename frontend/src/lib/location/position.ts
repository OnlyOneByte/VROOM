export interface LocationFix {
	latE6: number;
	lngE6: number;
	accuracyM: number | null;
}

export type LocationFixError = 'blocked' | 'unavailable' | 'timeout' | 'unsupported';

export class LocationFixFailed extends Error {
	constructor(readonly reason: LocationFixError) {
		super(FIX_MESSAGES[reason]);
		this.name = 'LocationFixFailed';
	}
}

export const FIX_MESSAGES: Record<LocationFixError, string> = {
	blocked:
		"Location access is blocked for this site. Allow it in your browser's site settings, then try again.",
	unavailable: "Couldn't find your location. Move somewhere with a clearer signal and try again.",
	timeout: 'Finding your location took too long. Try again.',
	unsupported: "This browser can't share a location."
};

export const DEMO_FIX: LocationFix = { latE6: 45_000_000, lngE6: -100_000_000, accuracyM: 25 };

const FIX_TIMEOUT_MS = 15_000;
const REUSE_FIX_MS = 60_000;

export const toE6 = (degrees: number): number => Math.round(degrees * 1_000_000);

function reasonOf(error: GeolocationPositionError): LocationFixError {
	if (error.code === error.PERMISSION_DENIED) return 'blocked';
	if (error.code === error.TIMEOUT) return 'timeout';
	return 'unavailable';
}

export function currentFix(options: { demo: boolean }): Promise<LocationFix> {
	if (options.demo) return Promise.resolve(DEMO_FIX);
	const geolocation = globalThis.navigator?.geolocation;
	if (!geolocation) return Promise.reject(new LocationFixFailed('unsupported'));
	return new Promise((resolve, reject) => {
		geolocation.getCurrentPosition(
			({ coords }) =>
				resolve({
					latE6: toE6(coords.latitude),
					lngE6: toE6(coords.longitude),
					accuracyM: Number.isFinite(coords.accuracy) ? Math.round(coords.accuracy) : null
				}),
			error => reject(new LocationFixFailed(reasonOf(error))),
			{ enableHighAccuracy: true, timeout: FIX_TIMEOUT_MS, maximumAge: REUSE_FIX_MS }
		);
	});
}

export function formatPoint(latE6: number, lngE6: number): string {
	return `${(latE6 / 1_000_000).toFixed(4)}, ${(lngE6 / 1_000_000).toFixed(4)}`;
}
