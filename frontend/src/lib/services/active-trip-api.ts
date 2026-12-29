import type { Trip, TripPurpose } from '#lib/types/index.ts';
import { apiClient } from './api-client';
import { buildQueryString } from './api-utils';
import { userTimeZone } from './analytics-api';
import { queuedFor } from '#lib/utils/sync/queued-for.ts';

export type CheckinKind = 'start' | 'manual' | 'auto' | 'resume' | 'end';

export interface TripDraft {
	id: string;
	vehicleId: string;
	startOdometer: number;
	purpose: TripPurpose;
	startedAt: string;
	startLocation: string | null;
	startLatE6: number | null;
	startLngE6: number | null;
	driverId?: string | null;
	note: string | null;
	clientId: string | null;
	canEnd: boolean;
}

export interface StartTripRequest {
	vehicleId: string;
	startOdometer: number;
	purpose: TripPurpose;
	startedAt: string;
	clientId: string;
	driverId?: string | null;
	startLocation?: string;
	startLatE6?: number;
	startLngE6?: number;
}

export interface CheckinPoint {
	clientId: string;
	recordedAt: string;
	latE6: number;
	lngE6: number;
	kind: CheckinKind;
	accuracyM?: number;
	note?: string;
}

export interface EndTripRequest {
	endOdometer: number;
	tripDate: string;
	endedAt: string;
	gpsDistanceM?: number;
	endLocation?: string;
	endLatE6?: number;
	endLngE6?: number;
	note?: string;
}

export const activeTripApi = {
	list(owner: string): Promise<TripDraft[]> {
		return apiClient.get<TripDraft[]>('/trips/active', queuedFor(owner));
	},

	start(data: StartTripRequest, owner: string): Promise<TripDraft> {
		return apiClient.post<TripDraft>('/trips/active', data, queuedFor(owner));
	},

	async checkIn(
		id: string,
		vehicleId: string,
		points: CheckinPoint[],
		owner: string
	): Promise<number> {
		const result = await apiClient.post<{ saved: number }>(
			`/trips/active/${id}/checkins`,
			{ vehicleId, points },
			queuedFor(owner)
		);
		return result.saved;
	},

	end(id: string, vehicleId: string, data: EndTripRequest, owner: string): Promise<Trip> {
		return apiClient.post<Trip>(
			`/trips/active/${id}/end`,
			{ vehicleId, ...data, timeZone: userTimeZone() },
			queuedFor(owner)
		);
	},

	async discard(id: string, vehicleId: string, owner: string): Promise<void> {
		await apiClient.delete(
			`/trips/active/${id}${buildQueryString({ vehicleId })}`,
			queuedFor(owner)
		);
	}
};
