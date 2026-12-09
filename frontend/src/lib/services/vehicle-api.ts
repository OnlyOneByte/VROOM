import type {
	ArchiveVehicleRequest,
	PaginatedResponse,
	PaymentScheduleEntry,
	Photo,
	UpdateVehicleRequest,
	Vehicle,
	VehicleFinancing,
	VehicleStats
} from '#lib/types/index.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';
import { apiClient } from './api-client';
import { buildQueryString } from './api-utils';
import { userTimeZone } from './analytics-api';
import { photoCollection } from './photo-api';
import {
	addCachedVehicle,
	cacheVehicles,
	currentOfflineQueueOwner,
	loadCachedVehicles,
	removeCachedVehicle,
	updateCachedVehicle
} from '#lib/utils/offline-storage.ts';
import { logsExpensesOn } from '#lib/utils/vehicle-rules.ts';

const vehiclePhotos = (vehicleId: string) => photoCollection(`/vehicles/${vehicleId}/photos`);

export const vehicleApi = {
	async getVehicle(vehicleId: string): Promise<Vehicle> {
		const requestedFor = currentOfflineQueueOwner();
		const vehicle = await apiClient.get<Vehicle>(
			`/vehicles/${vehicleId}${buildQueryString({ timeZone: userTimeZone() })}`
		);
		if (logsExpensesOn(vehicle)) {
			updateCachedVehicle(vehicle, requestedFor);
		} else {
			removeCachedVehicle(vehicle.id, requestedFor);
		}
		return vehicle;
	},

	async getVehicles(opts?: {
		includeShared?: boolean;
		includeArchived?: boolean;
	}): Promise<Vehicle[]> {
		const qs = buildQueryString({
			include: opts?.includeShared ? 'shared' : undefined,
			archived: opts?.includeArchived ? 'include' : undefined,
			timeZone: userTimeZone()
		});
		const requestedFor = currentOfflineQueueOwner();
		const vehicles = await apiClient.get<Vehicle[]>(`/vehicles${qs}`);
		const listed = vehicles.filter(v => !v.archivedAt && logsExpensesOn(v));
		const shared = opts?.includeShared ? [] : loadCachedVehicles().filter(v => v.sharedAccess);
		cacheVehicles([...listed, ...shared], requestedFor);
		return vehicles;
	},

	async archiveVehicle(vehicleId: string, data: ArchiveVehicleRequest): Promise<Vehicle> {
		const requestedFor = currentOfflineQueueOwner();
		const vehicle = await apiClient.put<Vehicle>(`/vehicles/${vehicleId}/archive`, data);
		removeCachedVehicle(vehicleId, requestedFor);
		return vehicle;
	},

	async unarchiveVehicle(vehicleId: string): Promise<Vehicle> {
		const requestedFor = currentOfflineQueueOwner();
		const vehicle = await apiClient.delete<Vehicle>(`/vehicles/${vehicleId}/archive`);
		addCachedVehicle(vehicle, requestedFor);
		return vehicle;
	},

	async createVehicle(data: Partial<Vehicle>): Promise<Vehicle> {
		const requestedFor = currentOfflineQueueOwner();
		const vehicle = await apiClient.post<Vehicle>('/vehicles', data);
		addCachedVehicle(vehicle, requestedFor);
		return vehicle;
	},

	async updateVehicle(vehicleId: string, data: UpdateVehicleRequest): Promise<Vehicle> {
		const requestedFor = currentOfflineQueueOwner();
		const vehicle = await apiClient.put<Vehicle>(`/vehicles/${vehicleId}`, data);
		updateCachedVehicle(vehicle, requestedFor);
		return vehicle;
	},

	async getVehicleStats(vehicleId: string, period: TimePeriod): Promise<VehicleStats> {
		return apiClient.get<VehicleStats>(`/vehicles/${vehicleId}/stats?period=${period}`);
	},

	async deleteVehicle(vehicleId: string): Promise<void> {
		const requestedFor = currentOfflineQueueOwner();
		await apiClient.delete(`/vehicles/${vehicleId}`);
		removeCachedVehicle(vehicleId, requestedFor);
	},

	// The backend answers 200 with data: null when the vehicle has no financing; any error is real.
	async getFinancing(vehicleId: string): Promise<VehicleFinancing | null> {
		return apiClient.get<VehicleFinancing | null>(
			`/financing/vehicles/${vehicleId}/financing${buildQueryString({ timeZone: userTimeZone() })}`
		);
	},

	async getPaymentSchedule(financingId: string): Promise<PaymentScheduleEntry[]> {
		return apiClient.get<PaymentScheduleEntry[]>(
			`/financing/${financingId}/payments${buildQueryString({ timeZone: userTimeZone() })}`
		);
	},

	async createFinancing(
		vehicleId: string,
		data: Partial<Omit<VehicleFinancing, 'id' | 'vehicleId' | 'createdAt' | 'updatedAt'>>
	): Promise<VehicleFinancing> {
		return apiClient.post<VehicleFinancing>(`/financing/vehicles/${vehicleId}/financing`, data);
	},

	async updatePaymentAmount(financingId: string, paymentAmount: number): Promise<VehicleFinancing> {
		return apiClient.patch<VehicleFinancing>(`/financing/${financingId}/payment-amount`, {
			paymentAmount
		});
	},

	async payOffFinancing(financingId: string): Promise<VehicleFinancing> {
		return apiClient.put<VehicleFinancing>(`/financing/${financingId}/payoff`);
	},

	getPhotos(
		vehicleId: string,
		params?: { limit?: number; offset?: number }
	): Promise<PaginatedResponse<Photo>> {
		return vehiclePhotos(vehicleId).list(params);
	},

	uploadPhoto(vehicleId: string, file: File): Promise<Photo> {
		return vehiclePhotos(vehicleId).upload(file);
	},

	async setCoverPhoto(vehicleId: string, photoId: string): Promise<Photo> {
		return apiClient.put<Photo>(`/vehicles/${vehicleId}/photos/${photoId}/cover`);
	},

	deletePhoto(vehicleId: string, photoId: string): Promise<void> {
		return vehiclePhotos(vehicleId).remove(photoId);
	},

	getPhotoThumbnailUrl(vehicleId: string, photoId: string): string {
		return vehiclePhotos(vehicleId).thumbnailUrl(photoId);
	}
};
