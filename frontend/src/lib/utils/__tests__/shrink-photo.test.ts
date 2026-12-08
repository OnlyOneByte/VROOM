import { afterEach, describe, expect, it, vi } from 'vitest';
import { fittedSize, MAX_PHOTO_EDGE, SHRINK_ABOVE_BYTES, shrinkPhoto } from '../shrink-photo';

function photo(bytes: number, type = 'image/jpeg', name = 'receipt.jpeg'): File {
	return new File([new Uint8Array(bytes)], name, { type, lastModified: 1234 });
}

function stubDecoder(width: number, height: number, encodedBytes: number) {
	const close = vi.fn();
	vi.stubGlobal(
		'createImageBitmap',
		vi.fn(async () => ({ width, height, close }))
	);
	const drawImage = vi.fn();
	class FakeOffscreenCanvas {
		constructor(
			public width: number,
			public height: number
		) {}
		getContext() {
			return { drawImage };
		}
		convertToBlob() {
			return Promise.resolve(new Blob([new Uint8Array(encodedBytes)], { type: 'image/jpeg' }));
		}
	}
	vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
	return { close, drawImage };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('fittedSize', () => {
	it('scales the longest edge down to the limit and keeps the shape', () => {
		expect(fittedSize(4032, 3024)).toEqual({ width: MAX_PHOTO_EDGE, height: 1536 });
		expect(fittedSize(3000, 6000)).toEqual({ width: 1024, height: MAX_PHOTO_EDGE });
	});

	it('never scales a photo up', () => {
		expect(fittedSize(800, 600)).toEqual({ width: 800, height: 600 });
	});
});

describe('shrinkPhoto', () => {
	const large = SHRINK_ABOVE_BYTES + 1;

	it('leaves a photo under the size threshold alone', async () => {
		const small = photo(SHRINK_ABOVE_BYTES);
		expect(await shrinkPhoto(small)).toBe(small);
	});

	it('leaves files it cannot re-encode alone', async () => {
		const pdf = photo(large, 'application/pdf', 'receipt.pdf');
		const heic = photo(large, 'image/heic', 'receipt.heic');
		expect(await shrinkPhoto(pdf)).toBe(pdf);
		expect(await shrinkPhoto(heic)).toBe(heic);
	});

	it('re-encodes a large photo to a smaller JPEG at the edge limit', async () => {
		const { close, drawImage } = stubDecoder(4032, 3024, 400_000);
		const result = await shrinkPhoto(photo(large, 'image/png', 'receipt.png'));

		expect(result.name).toBe('receipt.jpg');
		expect(result.type).toBe('image/jpeg');
		expect(result.size).toBe(400_000);
		expect(result.lastModified).toBe(1234);
		expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, MAX_PHOTO_EDGE, 1536);
		expect(close).toHaveBeenCalled();
	});

	it('keeps the original when it is already within the edge limit', async () => {
		stubDecoder(2000, 1500, 100);
		const original = photo(large);
		expect(await shrinkPhoto(original)).toBe(original);
	});

	it('keeps the original when re-encoding would not make it smaller', async () => {
		stubDecoder(4032, 3024, large + 10);
		const original = photo(large);
		expect(await shrinkPhoto(original)).toBe(original);
	});

	it('keeps the original when the photo cannot be decoded', async () => {
		vi.stubGlobal(
			'createImageBitmap',
			vi.fn(async () => {
				throw new Error('bad image');
			})
		);
		const original = photo(large);
		expect(await shrinkPhoto(original)).toBe(original);
	});
});
