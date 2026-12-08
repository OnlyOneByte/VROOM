import type { DistanceUnit, LocationPrecision } from '#lib/types/settings.ts';
import { formatNumber } from '#lib/utils/formatters.ts';
import { REUSE_FIX_MS } from './fix-age.ts';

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
export { REUSE_FIX_MS };

export const toE6 = (degrees: number): number => Math.round(degrees * 1_000_000);

const MICRODEGREE_GRID: Record<LocationPrecision, number> = {
	exact: 1,
	approx: 10_000,
	city: 100_000
};

export function coarsenE6(value: number, precision: LocationPrecision): number {
	const step = MICRODEGREE_GRID[precision];
	return Math.round(value / step) * step || 0;
}

export function coarsenFix(fix: LocationFix, precision: LocationPrecision): LocationFix {
	if (precision === 'exact') return fix;
	return { ...fix, latE6: coarsenE6(fix.latE6, precision), lngE6: coarsenE6(fix.lngE6, precision) };
}

function reasonOf(error: GeolocationPositionError): LocationFixError {
	if (error.code === error.PERMISSION_DENIED) return 'blocked';
	if (error.code === error.TIMEOUT) return 'timeout';
	return 'unavailable';
}

const fixOf = (coords: GeolocationCoordinates): LocationFix => ({
	latE6: toE6(coords.latitude),
	lngE6: toE6(coords.longitude),
	accuracyM: Number.isFinite(coords.accuracy) ? Math.round(coords.accuracy) : null
});

export function watchFixes(
	onFix: (fix: LocationFix) => void,
	onError: (reason: LocationFixError) => void
): () => void {
	const geolocation = globalThis.navigator?.geolocation;
	if (!geolocation?.watchPosition) {
		onError('unsupported');
		return () => undefined;
	}
	const id = geolocation.watchPosition(
		({ coords }) => onFix(fixOf(coords)),
		error => onError(reasonOf(error)),
		{ enableHighAccuracy: true, maximumAge: 0 }
	);
	return () => geolocation.clearWatch(id);
}

export async function locationGranted(): Promise<boolean> {
	try {
		const status = await globalThis.navigator?.permissions?.query({ name: 'geolocation' });
		return status?.state === 'granted';
	} catch {
		return false;
	}
}

export function currentFix(options: { demo: boolean; maxAgeMs?: number }): Promise<LocationFix> {
	if (options.demo) return Promise.resolve(DEMO_FIX);
	const geolocation = globalThis.navigator?.geolocation;
	if (!geolocation) return Promise.reject(new LocationFixFailed('unsupported'));
	return new Promise((resolve, reject) => {
		geolocation.getCurrentPosition(
			({ coords }) => resolve(fixOf(coords)),
			error => reject(new LocationFixFailed(reasonOf(error))),
			{
				enableHighAccuracy: true,
				timeout: FIX_TIMEOUT_MS,
				maximumAge: options.maxAgeMs ?? REUSE_FIX_MS
			}
		);
	});
}

function degrees(valueE6: number, positive: string, negative: string): string {
	const hemisphere = valueE6 < 0 ? negative : positive;
	return `${formatNumber(Math.abs(valueE6) / 1_000_000, 4)}° ${hemisphere}`;
}

const FEET_PER_METRE = 3.28084;

export function formatShortDistance(metres: number, distanceUnit: DistanceUnit): string {
	return distanceUnit === 'miles'
		? `${formatNumber(Math.round(metres * FEET_PER_METRE), 0)} ft`
		: `${formatNumber(metres, 0)} m`;
}

export function formatAccuracy(metres: number, distanceUnit: DistanceUnit): string {
	return `±${formatShortDistance(metres, distanceUnit)}`;
}

export function formatPoint(latE6: number, lngE6: number): string {
	return `${degrees(latE6, 'N', 'S')}, ${degrees(lngE6, 'E', 'W')}`;
}
