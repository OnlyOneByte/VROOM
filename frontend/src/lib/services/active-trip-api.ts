import type { Trip, TripPurpose } from '#lib/types/index.ts';
import { apiClient } from './api-client';
import { buildQueryString } from './api-utils';
import { userTimeZone } from './analytics-api';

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
	list(): Promise<TripDraft[]> {
		return apiClient.get<TripDraft[]>('/trips/active');
	},

	start(data: StartTripRequest): Promise<TripDraft> {
		return apiClient.post<TripDraft>('/trips/active', data);
	},

	async checkIn(id: string, vehicleId: string, points: CheckinPoint[]): Promise<number> {
		const result = await apiClient.post<{ saved: number }>(`/trips/active/${id}/checkins`, {
			vehicleId,
			points
		});
		return result.saved;
	},

	end(id: string, vehicleId: string, data: EndTripRequest): Promise<Trip> {
		return apiClient.post<Trip>(`/trips/active/${id}/end`, {
			vehicleId,
			...data,
			timeZone: userTimeZone()
		});
	},

	async discard(id: string, vehicleId: string): Promise<void> {
		await apiClient.delete(`/trips/active/${id}${buildQueryString({ vehicleId })}`);
	}
};
