import { apiClient } from './api-client';

export interface DeletedLocationCounts {
	expenses: number;
	odometer: number;
	trips: number;
	drafts: number;
	checkins: number;
}

export interface PlaceSuggestion {
	label: string;
	distanceM: number;
	uses: number;
}

export interface NearbyPlace {
	label: string;
	kind: 'fuel_station' | 'charger' | 'place' | 'address';
	address: string;
	distanceM: number;
}

export interface ReverseResult {
	candidates: NearbyPlace[];
	attribution: string | null;
	configured: boolean;
}

export const locationApi = {
	async reverse(
		point: { latE6: number; lngE6: number },
		options: { lang?: string; prefer?: 'fuel' } = {}
	): Promise<ReverseResult> {
		return apiClient.post<ReverseResult>('/location/reverse', {
			latE6: point.latE6,
			lngE6: point.lngE6,
			...(options.lang && { lang: options.lang }),
			...(options.prefer && { prefer: options.prefer })
		});
	},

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
