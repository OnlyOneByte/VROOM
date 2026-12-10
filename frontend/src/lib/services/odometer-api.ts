import type { OdometerEntry, PaginatedResponse, Photo } from '#lib/types/index.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { userTimeZone } from './analytics-api';
import { apiClient, withPagination, type ApiOptions } from './api-client';
import { entityPhotos } from './photo-api';

const ODOMETER_ORDER_CODES: ReadonlySet<unknown> = new Set([
	'MILEAGE_BELOW_INITIAL',
	'MILEAGE_NOT_AFTER_EARLIER',
	'MILEAGE_NOT_BEFORE_LATER'
]);

export function isOdometerOrderError(error: unknown): error is ApiError {
	return (
		error instanceof ApiError &&
		error.statusCode === 400 &&
		ODOMETER_ORDER_CODES.has(error.details?.['messageCode'])
	);
}

interface CreateOdometerRequest {
	odometer: number;
	recordedAt: string;
	note?: string;
	driverId?: string | null;
	latE6?: number | null;
	lngE6?: number | null;
	location?: string | null;
	clientId?: string;
}

type UpdateOdometerRequest = Partial<Omit<CreateOdometerRequest, 'clientId'>> & {
	expectedUpdatedAt?: string;
};

export const odometerApi = {
	async getEntries(
		vehicleId: string,
		params?: { limit?: number; offset?: number }
	): Promise<PaginatedResponse<OdometerEntry>> {
		return apiClient.getPaginated<OdometerEntry>(withPagination(`/odometer/${vehicleId}`, params));
	},

	async getEntry(entryId: string): Promise<OdometerEntry> {
		return apiClient.get<OdometerEntry>(`/odometer/entry/${entryId}`);
	},

	async create(
		vehicleId: string,
		data: CreateOdometerRequest,
		options?: ApiOptions
	): Promise<OdometerEntry> {
		return apiClient.post<OdometerEntry>(
			`/odometer/${vehicleId}`,
			{ ...data, timeZone: userTimeZone() },
			options
		);
	},

	async update(
		entryId: string,
		data: UpdateOdometerRequest,
		options?: ApiOptions
	): Promise<OdometerEntry> {
		return apiClient.put<OdometerEntry>(
			`/odometer/${entryId}`,
			{ ...data, timeZone: userTimeZone() },
			options
		);
	},

	async delete(entryId: string, expectedUpdatedAt?: string, options?: ApiOptions): Promise<void> {
		const query = expectedUpdatedAt
			? `?expectedUpdatedAt=${encodeURIComponent(expectedUpdatedAt)}`
			: '';
		await apiClient.delete(`/odometer/${entryId}${query}`, options);
	},

	uploadPhoto(entryId: string, file: File, options?: ApiOptions): Promise<Photo> {
		return entityPhotos('odometer_entry', entryId).upload(file, options);
	}
};
