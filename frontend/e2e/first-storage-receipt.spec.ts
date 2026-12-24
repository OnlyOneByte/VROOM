import { test, expect, type Page } from '@playwright/test';
import {
	addSessionCookie,
	fulfillData,
	BACKEND_ERROR_CODES,
	fulfillError,
	mockApi,
	SETTINGS
} from './support/mock-api';

const CATEGORIES = ['vehicle_photos', 'expense_receipts', 'insurance_docs', 'odometer_readings'];

const FAKE_STORAGE = {
	id: 'fake',
	capability: 'storage',
	label: 'Fake (testing)',
	shortLabel: 'Fake',
	description: 'In-memory storage for tests',
	scope: 'user',
	connect: 'none',
	fields: [],
	secrets: [],
	features: {
		photoOnly: false,
		backupSheets: false,
		defaultPhotoRootPath: 'photos',
		defaultFolders: Object.fromEntries(CATEGORIES.map(c => [c, c]))
	}
};

type StorageConfig = {
	defaults: Record<string, string | null>;
	providerCategories: Record<string, Record<string, { enabled: boolean; folderPath: string }>>;
};

async function mockNewAccountStorage(page: Page) {
	const providers: Array<Record<string, unknown>> = [];
	const storageConfig: StorageConfig = {
		defaults: Object.fromEntries(CATEGORIES.map(c => [c, null])),
		providerCategories: {}
	};
	const uploads: number[] = [];

	await page.route(
		url => url.pathname === '/api/v1/providers/catalog',
		route => fulfillData(route, [FAKE_STORAGE])
	);
	await page.route(
		url => url.pathname === '/api/v1/providers',
		async route => {
			if (route.request().method() !== 'POST') return fulfillData(route, providers);
			const body = route.request().postDataJSON() as Record<string, unknown>;
			const created = {
				id: 'storage-1',
				domain: 'storage',
				providerType: body['providerType'],
				displayName: body['displayName'],
				status: 'active',
				config: body['config'] ?? {},
				createdAt: '2026-11-30T12:00:00.000Z'
			};
			providers.push(created);
			storageConfig.providerCategories[created.id] = Object.fromEntries(
				CATEGORIES.map(c => [c, { enabled: true, folderPath: c }])
			);
			for (const c of CATEGORIES) storageConfig.defaults[c] ??= created.id;
			return fulfillData(route, created, 201);
		}
	);
	await page.route(
		url => url.pathname === '/api/v1/settings',
		async route => {
			if (route.request().method() === 'PUT') {
				const update = route.request().postDataJSON() as { storageConfig?: StorageConfig };
				if (update.storageConfig) {
					Object.assign(storageConfig.defaults, update.storageConfig.defaults);
					Object.assign(storageConfig.providerCategories, update.storageConfig.providerCategories);
				}
			}
			return fulfillData(route, { ...SETTINGS, storageConfig });
		}
	);
	await page.route(/\/api\/v1\/photos\/expense\/[^/]+$/, async route => {
		if (route.request().method() !== 'POST') return route.fallback();
		if (!storageConfig.defaults['expense_receipts']) {
			return fulfillError(
				route,
				400,
				BACKEND_ERROR_CODES.invalid,
				'No storage provider configured for this photo category'
			);
		}
		uploads.push(Date.now());
		return fulfillData(
			route,
			{ id: `photo-${uploads.length}`, fileName: 'receipt.jpg', mimeType: 'image/jpeg' },
			201
		);
	});

	return { storageConfig, uploads };
}

test.describe('A new account adds its first storage, then a receipt', () => {
	test.use({ serviceWorkers: 'block' });

	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	test('the first storage becomes the photo source and the receipt uploads with the expense', async ({
		page
	}) => {
		await mockApi(page);
		const state = await mockNewAccountStorage(page);

		await page.goto('/expenses/new');
		await page.getByRole('button', { name: /More details/ }).click();
		await page.getByRole('button', { name: 'Add', exact: true }).click();
		const dialog = page.getByRole('dialog');
		await expect(dialog.getByText('No photo storage set up yet')).toBeVisible();
		await dialog.getByRole('link', { name: 'Set up storage' }).click();

		await expect(page).toHaveURL(/\/settings\/storage/);
		await page.getByRole('button', { name: 'Add storage' }).click();
		await expect(page).toHaveURL(/\/settings\/providers\/new/);
		await page.getByLabel('Name', { exact: true }).fill('Test storage');
		await page.getByRole('button', { name: 'Save storage' }).click();
		await expect(page).toHaveURL(/\/settings\/storage/);
		expect(state.storageConfig.defaults['expense_receipts']).toBe('storage-1');

		await page.goto('/expenses/new');
		await page.getByRole('radio', { name: 'Misc' }).click();
		await page.getByLabel('Amount *').fill('42.50');
		await page.getByRole('button', { name: /More details/ }).click();
		await page.getByRole('button', { name: 'Add', exact: true }).click();
		await expect(dialog.getByText('Drop files here or click to browse')).toBeVisible();
		await dialog.locator('input[type="file"]').setInputFiles({
			name: 'receipt.jpg',
			mimeType: 'image/jpeg',
			buffer: Buffer.from('receipt')
		});
		await dialog.getByRole('button', { name: /^Add \(1\)$/ }).click();
		await expect(dialog.getByText('Added. It uploads when you save.')).toBeVisible();
		await dialog.getByRole('button', { name: 'Close' }).last().click();
		await expect(page.getByText('1 file queued. Will upload on save.')).toBeVisible();
		await page.getByRole('button', { name: 'Save expense' }).click();

		await expect(page).toHaveURL(/\/expenses$/);
		await expect.poll(() => state.uploads.length).toBe(1);
		await expect(page.getByText("didn't upload")).toHaveCount(0);
		await expect(page.getByText("wasn't saved")).toHaveCount(0);
	});
});
