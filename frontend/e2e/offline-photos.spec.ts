import { test, expect, type Page } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi, SETTINGS } from './support/mock-api';

const CATEGORIES = ['vehicle_photos', 'expense_receipts', 'insurance_docs', 'odometer_readings'];

async function mockPhotoStorage(page: Page) {
	const storageConfig = {
		defaults: Object.fromEntries(CATEGORIES.map(c => [c, 'storage-1'])),
		providerCategories: {
			'storage-1': Object.fromEntries(CATEGORIES.map(c => [c, { enabled: true, folderPath: c }]))
		}
	};
	await page.route(
		url => url.pathname === '/api/v1/settings',
		route => fulfillData(route, { ...SETTINGS, storageConfig })
	);
	await page.route(
		url => url.pathname === '/api/v1/providers',
		route =>
			fulfillData(route, [
				{
					id: 'storage-1',
					domain: 'storage',
					providerType: 'fake',
					displayName: 'Test storage',
					status: 'active',
					config: {},
					createdAt: '2026-11-30T12:00:00.000Z'
				}
			])
	);
}

function largePhoto(page: Page): Promise<string> {
	return page.evaluate(async () => {
		const canvas = document.createElement('canvas');
		canvas.width = 3000;
		canvas.height = 2250;
		const context = canvas.getContext('2d')!;
		const pixels = context.createImageData(canvas.width, canvas.height);
		for (let i = 0; i < pixels.data.length; i++) pixels.data[i] = (i * 2654435761) % 251;
		context.putImageData(pixels, 0, 0);
		const blob = await new Promise<Blob>(resolve =>
			canvas.toBlob(b => resolve(b!), 'image/jpeg', 0.95)
		);
		const bytes = new Uint8Array(await blob.arrayBuffer());
		let binary = '';
		for (const byte of bytes) binary += String.fromCharCode(byte);
		return btoa(binary);
	});
}

type StoredPhoto = { name: string; type: string; size: number; width: number; height: number };

function queuedPhotos(page: Page): Promise<StoredPhoto[]> {
	return page.evaluate(async () => {
		const files = await new Promise<File[]>(resolve => {
			const open = indexedDB.open('vroom_offline_photos', 1);
			open.onerror = () => resolve([]);
			open.onsuccess = () => {
				const db = open.result;
				const all = db.transaction('photos').objectStore('photos').getAll();
				all.onerror = () => {
					db.close();
					resolve([]);
				};
				all.onsuccess = () => {
					db.close();
					resolve((all.result as File[][]).flat());
				};
			};
		});
		return Promise.all(
			files.map(async file => {
				const bitmap = await createImageBitmap(file);
				const { width, height } = bitmap;
				bitmap.close();
				return { name: file.name, type: file.type, size: file.size, width, height };
			})
		);
	});
}

test.describe('Photos added while offline', () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		await mockPhotoStorage(page);
	});

	test('a large photo is stored smaller with the queued expense', async ({ page }) => {
		await page.goto('/expenses/new');
		await expect(page.getByRole('heading', { name: 'New expense' })).toBeVisible();
		const original = Buffer.from(await largePhoto(page), 'base64');
		expect(original.length).toBeGreaterThan(2 * 1024 * 1024);

		await page.route('**/api/v1/**', route => route.abort('internetdisconnected'));
		await expect(async () => {
			await page.evaluate(() => window.dispatchEvent(new Event('offline')));
			await expect(page.getByText('Offline mode - will sync when online')).toBeVisible({
				timeout: 1000
			});
		}).toPass({ timeout: 20_000 });

		await page.getByRole('radio', { name: 'Misc' }).click();
		await page.getByLabel('Amount *').fill('42.50');
		await page.getByRole('button', { name: /More details/ }).click();
		await page.getByRole('button', { name: 'Add', exact: true }).click();
		const dialog = page.getByRole('dialog');
		await dialog.locator('input[type="file"]').setInputFiles({
			name: 'receipt.jpeg',
			mimeType: 'image/jpeg',
			buffer: original
		});
		await dialog.getByRole('button', { name: /^Add \(1\)$/ }).click();
		await dialog.getByRole('button', { name: 'Close' }).last().click();
		await page.getByRole('button', { name: 'Save expense' }).click();
		await expect(page.getByText('Expense saved offline. Will sync when online.')).toBeVisible();

		const stored = await queuedPhotos(page);
		expect(stored).toHaveLength(1);
		const [photo] = stored;
		expect(photo?.name).toBe('receipt.jpg');
		expect(photo?.type).toBe('image/jpeg');
		expect(photo?.size).toBeGreaterThan(0);
		expect(photo?.size).toBeLessThan(original.length);
		expect(photo?.width).toBe(2048);
		expect(photo?.height).toBe(1536);
	});
});
