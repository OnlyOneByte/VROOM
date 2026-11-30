import type {
	CreateShareRequest,
	GrantedShare,
	ReceivedShare,
	ShareLevel,
	ShareNotification,
	VehicleShare
} from '#lib/types/index.ts';
import { apiClient } from './api-client';

export const shareApi = {
	async invite(data: CreateShareRequest): Promise<VehicleShare> {
		return apiClient.post<VehicleShare>('/shares', data);
	},

	async listGranted(): Promise<GrantedShare[]> {
		return apiClient.get<GrantedShare[]>('/shares/granted');
	},

	async listForVehicle(vehicleId: string): Promise<GrantedShare[]> {
		return apiClient.get<GrantedShare[]>(`/shares/vehicle/${vehicleId}`);
	},

	async changeLevel(id: string, level: ShareLevel): Promise<VehicleShare> {
		return apiClient.put<VehicleShare>(`/shares/${id}`, { level });
	},

	async setFinancials(
		id: string,
		show: boolean
	): Promise<{ showsFinancials: boolean; financialsViaRole: boolean }> {
		return apiClient.put(`/shares/${id}/financials`, { show });
	},

	async revoke(id: string): Promise<void> {
		await apiClient.delete(`/shares/${id}`);
	},

	async resend(id: string): Promise<GrantedShare> {
		return apiClient.post<GrantedShare>(`/shares/${id}/resend`);
	},

	async listReceived(): Promise<ReceivedShare[]> {
		return apiClient.get<ReceivedShare[]>('/shares/received');
	},

	async accept(id: string): Promise<VehicleShare> {
		return apiClient.post<VehicleShare>(`/shares/${id}/accept`);
	},

	async decline(id: string): Promise<void> {
		await apiClient.post(`/shares/${id}/decline`);
	},

	async listNotifications(): Promise<ShareNotification[]> {
		return apiClient.get<ShareNotification[]>('/shares/notifications');
	},

	async markNotificationRead(id: string): Promise<void> {
		await apiClient.put(`/shares/notifications/${id}/read`);
	},

	async markAllNotificationsRead(): Promise<void> {
		await apiClient.put('/shares/notifications/read');
	}
};
