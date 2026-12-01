import { test, expect, type Page } from '@playwright/test';
import { E2E_USER, addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const PREVIEW = { success: true, preview: { vehicles: 2, expenses: 14, insurance: 1 } };

async function mockStorage(page: Page, { backups }: { backups: boolean }) {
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
	if (!backups) return;
	await page.route(
		url => url.pathname === '/api/v1/settings',
		route => {
			if (route.request().method() !== 'GET') return route.fallback();
			return fulfillData(route, {
				id: 'settings-1',
				userId: E2E_USER.id,
				currencyUnit: 'USD',
				backupConfig: {
					providers: { drive: { enabled: true, folderPath: 'Backups', retentionCount: 10 } }
				},
				syncInactivityMinutes: 5,
				syncOnInactivity: true,
				createdAt: '2024-01-01T12:00:00.000Z',
				updatedAt: '2024-01-01T12:00:00.000Z'
			});
		}
	);
}

async function mockRestore(page: Page, backups = true) {
	await mockStorage(page, { backups });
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

async function openDialog(page: Page) {
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto('/settings/storage');
	await page.getByRole('button', { name: 'Restore…' }).click();
	return page.getByRole('dialog');
}

async function openRestore(page: Page) {
	const dialog = await openDialog(page);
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

	test('with no backup storage it opens straight on the file picker', async ({ page }) => {
		await mockRestore(page, false);
		const dialog = await openDialog(page);

		await expect(dialog.getByLabel('Backup file')).toBeFocused();
		await expect(dialog.getByText('Upload file')).toHaveCount(0);
		await expect(dialog.getByRole('button', { name: 'Back', exact: true })).toHaveCount(0);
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
