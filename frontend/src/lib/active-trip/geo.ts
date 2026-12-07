import type { DistanceUnit } from '#lib/types/settings.ts';

const EARTH_RADIUS_M = 6_371_008.8;
const METRES_PER_MILE = 1609.344;

export const FRESH_FIX_MAX_AGE_MS = 10_000;

const radians = (valueE6: number) => (valueE6 / 1_000_000) * (Math.PI / 180);

export interface GeoPoint {
	latE6: number;
	lngE6: number;
}

export function haversineM(from: GeoPoint, to: GeoPoint): number {
	const lat1 = radians(from.latE6);
	const lat2 = radians(to.latE6);
	const dLat = lat2 - lat1;
	const dLng = radians(to.lngE6) - radians(from.lngE6);
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
	return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function pathLengthM(points: readonly GeoPoint[]): number {
	let total = 0;
	for (let i = 1; i < points.length; i++) {
		total += haversineM(points[i - 1] as GeoPoint, points[i] as GeoPoint);
	}
	return Math.round(total);
}

export function metresIn(metres: number, unit: DistanceUnit): number {
	return unit === 'miles' ? metres / METRES_PER_MILE : metres / 1000;
}
