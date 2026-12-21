import type { TransferOffer, TransferOverview, TransferRequest } from '#lib/types/index.ts';
import { apiClient } from './api-client';

export const transferApi = {
	async list(): Promise<TransferOverview> {
		return apiClient.get<TransferOverview>('/transfers');
	},

	async offer(data: TransferRequest): Promise<TransferOffer> {
		return apiClient.post<TransferOffer>('/transfers', data);
	},

	async cancel(id: string): Promise<void> {
		await apiClient.delete(`/transfers/${id}`);
	},

	async decline(id: string): Promise<void> {
		await apiClient.post(`/transfers/${id}/decline`);
	},

	async accept(id: string): Promise<TransferOffer> {
		return apiClient.post<TransferOffer>(`/transfers/${id}/accept`);
	}
};
