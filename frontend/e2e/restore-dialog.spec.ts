import { test, expect, type Page } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const PREVIEW = { success: true, preview: { vehicles: 2, expenses: 14, insurance: 1 } };

async function mockStorage(page: Page) {
	await page.route(
		url => url.pathname === '/api/v1/providers/catalog',
		route => fulfillData(route, [])
	);
	await page.route(
		url => url.pathname === '/api/v1/providers',
		route =>
			fulfillData(route, [
				{
					id: 'drive',
					domain: 'storage',
					providerType: 'google-drive',
					displayName: 'Family Drive',
					status: 'active',
					config: {},
					createdAt: '2026-01-01T00:00:00.000Z'
				}
			])
	);
}

async function mockRestore(page: Page) {
	await mockStorage(page);
	const requests: string[] = [];
	let release: () => void = () => {};
	const held = new Promise<void>(resolve => (release = resolve));
	await page.route(
		url => url.pathname === '/api/v1/sync/restore/from-backup',
		async route => {
			requests.push(route.request().method());
			if (requests.length === 1) return fulfillData(route, PREVIEW);
			await held;
			return fulfillData(route, { success: true });
		}
	);
	return { requests, release };
}

async function openRestore(page: Page) {
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto('/settings/storage');
	await page.getByRole('button', { name: 'Restore…' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByText('Upload file').click();
	await dialog.getByLabel('Backup file').setInputFiles({
		name: 'vroom-backup.zip',
		mimeType: 'application/zip',
		buffer: Buffer.from('zip-bytes')
	});
	await expect(dialog.getByRole('heading', { name: 'Preview import' })).toBeVisible();
	return dialog;
}

test.describe('The restore dialog', () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test('a press outside the dialog closes it before a restore starts', async ({ page }) => {
		await mockRestore(page);
		const dialog = await openRestore(page);

		await page.mouse.click(8, 8);

		await expect(dialog).toBeHidden();
	});

	test('while a restore runs, a press outside and Escape leave it open until it finishes', async ({
		page
	}) => {
		const { requests, release } = await mockRestore(page);
		const dialog = await openRestore(page);

		await dialog.getByRole('button', { name: 'Merge' }).click();
		await expect.poll(() => requests.length).toBe(2);
		await expect(dialog.getByRole('button', { name: /Restoring/ })).toBeVisible();

		await page.mouse.click(8, 8);
		await page.keyboard.press('Escape');
		await page.waitForTimeout(1000);
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole('button', { name: /Restoring/ })).toBeVisible();
		await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();

		release();
		await expect(dialog).toBeHidden();
	});
});
