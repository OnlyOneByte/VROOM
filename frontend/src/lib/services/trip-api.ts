import type {
	PaginatedResponse,
	Trip,
	TripPurpose,
	TripRoute,
	TripSummary
} from '#lib/types/index.ts';
import { apiClient } from './api-client';
import { buildQueryString } from './api-utils';
import { userTimeZone } from './analytics-api';

interface TripListFilters {
	vehicleId?: string;
	purpose?: TripPurpose;
	limit?: number;
	offset?: number;
}

interface CreateTripRequest {
	vehicleId: string;
	startOdometer: number;
	endOdometer: number;
	purpose: TripPurpose;
	tripDate: string;
	startLocation?: string;
	endLocation?: string;
	note?: string;
	driverId?: string | null;
	startLatE6?: number | null;
	startLngE6?: number | null;
	endLatE6?: number | null;
	endLngE6?: number | null;
}

type UpdateTripRequest = Partial<
	Omit<CreateTripRequest, 'vehicleId' | 'startLocation' | 'endLocation' | 'note'>
> & {
	startLocation?: string | null;
	endLocation?: string | null;
	note?: string | null;
};

export const tripApi = {
	async list(filters?: TripListFilters): Promise<PaginatedResponse<Trip>> {
		const qs = buildQueryString({
			vehicleId: filters?.vehicleId || undefined,
			purpose: filters?.purpose || undefined,
			limit: filters?.limit,
			offset: filters?.offset
		});
		return apiClient.getPaginated<Trip>(`/trips${qs}`);
	},

	async getSummary(params?: { vehicleId?: string; rate?: number }): Promise<TripSummary> {
		const qs = buildQueryString({
			vehicleId: params?.vehicleId || undefined,
			rate: params?.rate
		});
		return apiClient.get<TripSummary>(`/trips/summary${qs}`);
	},

	async route(id: string, vehicleId: string): Promise<TripRoute> {
		return apiClient.get<TripRoute>(`/trips/${id}/checkins${buildQueryString({ vehicleId })}`);
	},

	async create(data: CreateTripRequest): Promise<Trip> {
		return apiClient.post<Trip>('/trips', { ...data, timeZone: userTimeZone() });
	},

	async update(id: string, data: UpdateTripRequest): Promise<Trip> {
		return apiClient.put<Trip>(`/trips/${id}`, { ...data, timeZone: userTimeZone() });
	},

	async delete(id: string, keepOdometer = true): Promise<void> {
		const qs = keepOdometer
			? ''
			: buildQueryString({ keepOdometer: 'false', timeZone: userTimeZone() });
		await apiClient.delete(`/trips/${id}${qs}`);
	}
};

export type { TripListFilters, CreateTripRequest, UpdateTripRequest };
