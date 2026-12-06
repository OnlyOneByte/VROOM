import { apiClient } from './api-client';

export interface DeletedLocationCounts {
	expenses: number;
	odometer: number;
	trips: number;
}

export interface PlaceSuggestion {
	label: string;
	distanceM: number;
	uses: number;
}

export const locationApi = {
	async places(point: { latE6: number; lngE6: number }): Promise<PlaceSuggestion[]> {
		return apiClient.post<PlaceSuggestion[]>('/location/places', {
			latE6: point.latE6,
			lngE6: point.lngE6
		});
	},

	async deleteAll(options: { labels: boolean }): Promise<DeletedLocationCounts> {
		return apiClient.delete<DeletedLocationCounts>('/location', { body: options });
	}
};
