export const SHRINK_ABOVE_BYTES = 2 * 1024 * 1024;
export const MAX_PHOTO_EDGE = 2048;
const JPEG_QUALITY = 0.85;
const SHRINKABLE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function fittedSize(
	width: number,
	height: number,
	maxEdge = MAX_PHOTO_EDGE
): { width: number; height: number } {
	const scale = Math.min(1, maxEdge / Math.max(width, height));
	return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

async function encodeJpeg(bitmap: ImageBitmap, width: number, height: number): Promise<Blob> {
	if (typeof OffscreenCanvas !== 'undefined') {
		const canvas = new OffscreenCanvas(width, height);
		canvas.getContext('2d')?.drawImage(bitmap, 0, 0, width, height);
		return canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
	}
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	canvas.getContext('2d')?.drawImage(bitmap, 0, 0, width, height);
	return new Promise((resolve, reject) =>
		canvas.toBlob(
			blob => (blob ? resolve(blob) : reject(new Error('Photo could not be encoded'))),
			'image/jpeg',
			JPEG_QUALITY
		)
	);
}

export async function shrinkPhoto(file: File): Promise<File> {
	if (file.size <= SHRINK_ABOVE_BYTES || !SHRINKABLE_TYPES.has(file.type)) return file;
	if (typeof createImageBitmap === 'undefined') return file;
	try {
		const bitmap = await createImageBitmap(file);
		try {
			const size = fittedSize(bitmap.width, bitmap.height);
			if (size.width === bitmap.width && size.height === bitmap.height) return file;
			const blob = await encodeJpeg(bitmap, size.width, size.height);
			if (blob.size >= file.size) return file;
			const name = file.name.replace(/\.[^.]+$/, '') + '.jpg';
			return new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified });
		} finally {
			bitmap.close();
		}
	} catch {
		return file;
	}
}

export function shrinkPhotos(files: File[]): Promise<File[]> {
	return Promise.all(files.map(shrinkPhoto));
}
