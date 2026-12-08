export const SHRINK_ABOVE_BYTES = 2 * 1024 * 1024;
export const MAX_PHOTO_EDGE = 2048;
const JPEG_QUALITY = 0.85;
const SHRINKABLE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

type Drawable = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export function fittedSize(
	width: number,
	height: number,
	maxEdge = MAX_PHOTO_EDGE
): { width: number; height: number } {
	const scale = Math.min(1, maxEdge / Math.max(width, height));
	return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

function paint(context: Drawable | null, bitmap: ImageBitmap, width: number, height: number) {
	if (!context) throw new Error('No drawing surface');
	context.fillStyle = '#ffffff';
	context.fillRect(0, 0, width, height);
	context.drawImage(bitmap, 0, 0, width, height);
}

async function encodeJpeg(bitmap: ImageBitmap, width: number, height: number): Promise<Blob> {
	if (typeof OffscreenCanvas !== 'undefined') {
		const canvas = new OffscreenCanvas(width, height);
		paint(canvas.getContext('2d'), bitmap, width, height);
		return canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
	}
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	paint(canvas.getContext('2d'), bitmap, width, height);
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
		const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
		try {
			const size = fittedSize(bitmap.width, bitmap.height);
			if (size.width === bitmap.width && size.height === bitmap.height) return file;
			const blob = await encodeJpeg(bitmap, size.width, size.height);
			if (blob.size === 0 || blob.size >= file.size) return file;
			const name = file.name.replace(/\.[^.]+$/, '') + '.jpg';
			return new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified });
		} finally {
			bitmap.close();
		}
	} catch {
		return file;
	}
}

export async function shrinkPhotos(files: File[]): Promise<File[]> {
	const shrunk: File[] = [];
	for (const file of files) shrunk.push(await shrinkPhoto(file));
	return shrunk;
}
