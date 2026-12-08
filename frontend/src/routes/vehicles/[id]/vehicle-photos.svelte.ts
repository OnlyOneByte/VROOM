import { vehicleApi } from '#lib/services/vehicle-api.ts';
import type { Photo } from '#lib/types/index.ts';
import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';

export function useVehiclePhotos(vehicleId: () => string) {
	let photos = $state<Photo[]>([]);
	let isLoading = $state(false);

	const coverPhotoUrl = $derived.by(() => {
		const cover = photos.find(p => p.isCover);
		if (!cover) return null;
		return vehicleApi.getPhotoThumbnailUrl(vehicleId(), cover.id);
	});

	async function load() {
		isLoading = true;
		try {
			const photosResult = await vehicleApi.getPhotos(vehicleId());
			photos = photosResult.data;
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't load photos");
		} finally {
			isLoading = false;
		}
	}

	function add(photo: Photo) {
		photos = [...photos, photo];
	}

	async function remove(photoId: string) {
		try {
			await vehicleApi.deletePhoto(vehicleId(), photoId);
			photos = photos.filter(p => p.id !== photoId);
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't delete the photo");
		}
	}

	async function setCover(photoId: string) {
		try {
			const updated = await vehicleApi.setCoverPhoto(vehicleId(), photoId);
			photos = photos.map(p => ({
				...p,
				isCover: p.id === updated.id
			}));
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't set the cover photo");
		}
	}

	return {
		get photos() {
			return photos;
		},
		get isLoading() {
			return isLoading;
		},
		get coverPhotoUrl() {
			return coverPhotoUrl;
		},
		load,
		add,
		remove,
		setCover
	};
}
