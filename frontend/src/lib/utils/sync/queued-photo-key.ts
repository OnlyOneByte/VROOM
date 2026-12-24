export interface PhotoKeyed {
	clientId?: string;
	photoKey?: string;
}

export function queuedPhotoKey(entry: PhotoKeyed): string | undefined {
	return entry.photoKey ?? entry.clientId;
}
