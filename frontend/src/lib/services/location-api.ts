import { apiClient } from './api-client';

export interface DeletedLocationCounts {
	expenses: number;
	odometer: number;
	trips: number;
}

export const locationApi = {
	async deleteAll(options: { labels: boolean }): Promise<DeletedLocationCounts> {
		return apiClient.delete<DeletedLocationCounts>('/location', { body: options });
	}
};
