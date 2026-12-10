import type { PaginatedResponse, Photo } from '#lib/types/index.ts';
import { apiClient, getApiBaseUrl, withPagination, type ApiOptions } from './api-client';

export function photoCollection(collectionPath: string) {
	return {
		list(params?: { limit?: number; offset?: number }): Promise<PaginatedResponse<Photo>> {
			return apiClient.getPaginated<Photo>(withPagination(collectionPath, params));
		},

		upload(file: File, options?: ApiOptions): Promise<Photo> {
			const formData = new FormData();
			formData.append('photo', file);
			return apiClient.post<Photo>(collectionPath, formData, options);
		},

		async remove(photoId: string): Promise<void> {
			await apiClient.delete(`${collectionPath}/${photoId}`);
		},

		thumbnailUrl(photoId: string): string {
			return `${getApiBaseUrl()}${collectionPath}/${photoId}/thumbnail`;
		}
	};
}

export function entityPhotos(entityType: string, entityId: string) {
	return photoCollection(`/photos/${entityType}/${entityId}`);
}

export const orphanedPhotosApi = {
	async count(): Promise<number> {
		return (await apiClient.get<{ count: number }>('/photos/orphans')).count;
	},

	remove(): Promise<{ removed: number; failed: number }> {
		return apiClient.delete<{ removed: number; failed: number }>('/photos/orphans');
	}
};
