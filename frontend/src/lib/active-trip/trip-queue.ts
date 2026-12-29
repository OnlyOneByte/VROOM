import type {
	CheckinPoint,
	EndTripRequest,
	StartTripRequest,
	TripDraft
} from '#lib/services/active-trip-api.ts';
import type { Trip, TripPurpose } from '#lib/types/index.ts';
import type { DistanceUnit } from '#lib/types/settings.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { classifySyncFailure } from '#lib/utils/sync/classify-failure.ts';
import { pathLengthM, type GeoPoint } from './geo.ts';

export const MAX_POINTS_PER_BATCH = 200;

export interface LocalTrip {
	clientId: string;
	serverId: string | null;
	vehicleId: string;
	vehicleName: string;
	distanceUnit: DistanceUnit;
	startOdometer: number;
	purpose: TripPurpose;
	driverId?: string | null;
	startedAt: string;
	startLocation?: string;
	startPoint?: GeoPoint;
	points: CheckinPoint[];
	sentPoints: number;
	end: EndTripRequest | null;
	discarded: boolean;
	startTried?: boolean;
	refused?: string | null;
}

export interface TripQueueStore {
	read(): Promise<LocalTrip | null>;
	update(
		change: (stored: LocalTrip | null) => LocalTrip | null | undefined
	): Promise<LocalTrip | null>;
}

export interface TripQueueApi {
	start(data: StartTripRequest, owner: string): Promise<TripDraft>;
	checkIn(id: string, vehicleId: string, points: CheckinPoint[], owner: string): Promise<number>;
	end(id: string, vehicleId: string, data: EndTripRequest, owner: string): Promise<Trip>;
	discard(id: string, vehicleId: string, owner: string): Promise<void>;
}

export type FlushStep = 'start' | 'checkins' | 'end' | 'discard';

export type FlushOutcome =
	| { kind: 'idle' }
	| { kind: 'synced' }
	| { kind: 'saved'; trip: Trip }
	| { kind: 'discarded' }
	| { kind: 'waiting'; step: FlushStep; error: unknown }
	| { kind: 'rejected'; step: FlushStep; error: unknown; kept: boolean };

export function startRequestOf(trip: LocalTrip): StartTripRequest {
	return {
		vehicleId: trip.vehicleId,
		startOdometer: trip.startOdometer,
		purpose: trip.purpose,
		startedAt: trip.startedAt,
		clientId: trip.clientId,
		...(trip.driverId !== undefined && { driverId: trip.driverId }),
		...(trip.startLocation && { startLocation: trip.startLocation }),
		...(trip.startPoint && {
			startLatE6: trip.startPoint.latE6,
			startLngE6: trip.startPoint.lngE6
		})
	};
}

export function withEndPoint(points: CheckinPoint[], end: CheckinPoint): CheckinPoint[] {
	const last = points.at(-1);
	return last?.kind === 'end' && last.latE6 === end.latE6 && last.lngE6 === end.lngE6
		? points
		: [...points, end];
}

export function gpsDistanceOf(
	trip: Pick<LocalTrip, 'points'>,
	exact?: Pick<ReadonlyMap<string, GeoPoint>, 'get'>
): number {
	const ordered = [...trip.points].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
	return pathLengthM(exact ? ordered.map(p => exact.get(p.clientId) ?? p) : ordered);
}

const isStatus = (error: unknown, status: number) =>
	error instanceof ApiError && error.statusCode === status;

const sameTrip = (stored: LocalTrip | null, trip: LocalTrip): stored is LocalTrip =>
	stored?.clientId === trip.clientId;

export function nextStep(trip: LocalTrip): FlushStep | null {
	if (trip.discarded) return 'discard';
	if (trip.refused) return null;
	if (!trip.serverId) return 'start';
	if (trip.sentPoints < trip.points.length) return 'checkins';
	if (trip.end) return 'end';
	return null;
}

async function send(
	trip: LocalTrip,
	step: FlushStep,
	store: TripQueueStore,
	api: TripQueueApi,
	owner: string
): Promise<FlushOutcome | null> {
	const serverId = trip.serverId as string;
	if (step === 'discard') {
		const id = trip.serverId ?? (trip.startTried ? await draftIdOf(trip, api, owner) : null);
		if (id) {
			await api.discard(id, trip.vehicleId, owner).catch(error => {
				if (!isStatus(error, 404)) throw error;
			});
		}
		await store.update(stored => (sameTrip(stored, trip) ? null : undefined));
		return { kind: 'discarded' };
	}
	if (step === 'start') {
		if (!trip.startTried) {
			await store.update(stored =>
				sameTrip(stored, trip) ? { ...stored, startTried: true } : undefined
			);
		}
		const draft = await api.start(startRequestOf(trip), owner);
		await store.update(stored =>
			sameTrip(stored, trip) ? { ...stored, serverId: draft.id } : undefined
		);
		return null;
	}
	if (step === 'checkins') {
		const batch = trip.points.slice(trip.sentPoints, trip.sentPoints + MAX_POINTS_PER_BATCH);
		await api.checkIn(serverId, trip.vehicleId, batch, owner);
		await store.update(stored =>
			sameTrip(stored, trip)
				? {
						...stored,
						sentPoints: Math.min(
							stored.points.length,
							Math.max(stored.sentPoints, trip.sentPoints + batch.length)
						)
					}
				: undefined
		);
		return null;
	}
	const end = trip.end as EndTripRequest;
	const saved = await api.end(serverId, trip.vehicleId, end, owner);
	await store.update(stored => (sameTrip(stored, trip) ? null : undefined));
	return { kind: 'saved', trip: saved };
}

async function draftIdOf(
	trip: LocalTrip,
	api: TripQueueApi,
	owner: string
): Promise<string | null> {
	try {
		const { startLocation: _label, startPoint: _point, ...bare } = trip;
		return (await api.start(startRequestOf(bare), owner)).id;
	} catch (error) {
		if (classifySyncFailure(error) === 'terminal') return null;
		throw error;
	}
}

const tripGone = (error: unknown) => isStatus(error, 404) || isStatus(error, 403);

async function settleRejection(
	trip: LocalTrip,
	step: FlushStep,
	error: unknown,
	store: TripQueueStore
): Promise<FlushOutcome | null> {
	if (step === 'checkins' && !tripGone(error)) {
		const skipped = Math.min(trip.points.length, trip.sentPoints + MAX_POINTS_PER_BATCH);
		await store.update(stored =>
			sameTrip(stored, trip)
				? { ...stored, sentPoints: Math.min(stored.points.length, skipped) }
				: undefined
		);
		return null;
	}
	if (step === 'start') {
		const refused = userFacingErrorMessage(error);
		await store.update(stored => (sameTrip(stored, trip) ? { ...stored, refused } : undefined));
		return { kind: 'rejected', step, error, kept: true };
	}
	if (step === 'end' && !tripGone(error)) {
		await store.update(stored => (sameTrip(stored, trip) ? { ...stored, end: null } : undefined));
		return { kind: 'rejected', step, error, kept: true };
	}
	await store.update(stored => (sameTrip(stored, trip) ? null : undefined));
	return { kind: 'rejected', step, error, kept: false };
}

export async function flushTrip(
	store: TripQueueStore,
	api: TripQueueApi,
	owner: string
): Promise<FlushOutcome> {
	let sent = false;
	for (;;) {
		const trip = await store.read();
		const step = trip ? nextStep(trip) : null;
		if (!trip || !step) return trip || sent ? { kind: 'synced' } : { kind: 'idle' };
		try {
			const done = await send(trip, step, store, api, owner);
			if (done) return done;
		} catch (error) {
			if (classifySyncFailure(error) !== 'terminal') return { kind: 'waiting', step, error };
			const settled = await settleRejection(trip, step, error, store);
			if (settled) return settled;
		}
		sent = true;
	}
}

export function withoutLocations(trip: LocalTrip, labels: boolean): LocalTrip {
	const { startPoint: _startPoint, startLocation, end, ...rest } = trip;
	let kept: EndTripRequest | null = null;
	if (end) {
		const { endLatE6: _lat, endLngE6: _lng, gpsDistanceM: _gps, endLocation, ...base } = end;
		kept = { ...base, ...(!labels && endLocation && { endLocation }) };
	}
	return {
		...rest,
		...(!labels && startLocation && { startLocation }),
		points: [],
		sentPoints: 0,
		end: kept
	};
}

export function adoptDraft(
	draft: TripDraft,
	vehicle: { name: string; distanceUnit: DistanceUnit }
): LocalTrip {
	return {
		clientId: draft.clientId ?? draft.id,
		serverId: draft.id,
		vehicleId: draft.vehicleId,
		vehicleName: vehicle.name,
		distanceUnit: vehicle.distanceUnit,
		startOdometer: draft.startOdometer,
		purpose: draft.purpose,
		driverId: draft.driverId ?? null,
		startedAt: draft.startedAt,
		...(draft.startLocation && { startLocation: draft.startLocation }),
		points: [],
		sentPoints: 0,
		end: null,
		discarded: false
	};
}
