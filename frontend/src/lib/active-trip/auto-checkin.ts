import type { CheckinPoint } from '#lib/services/active-trip-api.ts';
import type { LocationFix } from '#lib/location/position.ts';
import type { CheckinSettings } from '#lib/types/settings.ts';
import { haversineM, type GeoPoint } from './geo.ts';

export const DEFAULT_CHECKIN_SETTINGS: CheckinSettings = {
	intervalMin: 5,
	distanceM: 1000,
	wakeLock: false
};

export const MAX_AUTO_ACCURACY_M = 100;
export const RESUME_AFTER_HIDDEN_MS = 60_000;

export interface KeptPoint {
	at: number;
	point: GeoPoint;
}

export function cadenceOf(saved: Partial<CheckinSettings> | null | undefined): CheckinSettings {
	return { ...DEFAULT_CHECKIN_SETTINGS, ...saved };
}

export const accurateEnough = (fix: LocationFix): boolean =>
	fix.accuracyM !== null && fix.accuracyM <= MAX_AUTO_ACCURACY_M;

export function lastKept(
	points: readonly CheckinPoint[],
	exact: Pick<ReadonlyMap<string, GeoPoint>, 'get'>
): KeptPoint | null {
	let last: CheckinPoint | undefined;
	for (const point of points) {
		if (!last || point.recordedAt >= last.recordedAt) last = point;
	}
	return last ? { at: Date.parse(last.recordedAt), point: exact.get(last.clientId) ?? last } : null;
}

export function dueForCheckin(
	fix: LocationFix,
	at: number,
	last: KeptPoint | null,
	cadence: CheckinSettings
): boolean {
	if (!accurateEnough(fix)) return false;
	if (!last) return true;
	return (
		at - last.at >= cadence.intervalMin * 60_000 || haversineM(last.point, fix) >= cadence.distanceM
	);
}
