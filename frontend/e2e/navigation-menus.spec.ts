import { test, expect } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';

test.describe('Navigation menus on a wide screen', () => {
	test.use({ viewport: { width: 1280, height: 800 } });

	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.goto('/dashboard');
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
	});

	test('More opens on the first press and closes on the next', async ({ page }) => {
		const more = page
			.getByRole('navigation', { name: 'Main' })
			.getByRole('button', { name: 'More' });

		await more.click();
		await expect(page.getByRole('dialog', { name: 'More' })).toBeVisible();
		await expect(more).toHaveAttribute('aria-expanded', 'true');

		await more.click({ delay: 100 });
		await expect(page.getByRole('dialog', { name: 'More' })).toBeHidden();
		await expect(more).toHaveAttribute('aria-expanded', 'false');
	});

	test('a press outside the More menu closes it', async ({ page }) => {
		await page.getByRole('button', { name: 'More' }).click();
		await expect(page.getByRole('dialog', { name: 'More' })).toBeVisible();

		await page.mouse.click(20, 600);
		await expect(page.getByRole('dialog', { name: 'More' })).toBeHidden();
	});

	test('the sync status panel opens on the first press and closes on the next', async ({
		page
	}) => {
		const status = page.getByRole('button', { name: /^Sync status:/ });

		await status.click();
		await expect(page.getByRole('dialog', { name: 'Sync status' })).toBeVisible();

		await status.click({ delay: 100 });
		await expect(page.getByRole('dialog', { name: 'Sync status' })).toBeHidden();
		await expect(status).toBeFocused();
	});
});

test.describe('Navigation menus on a phone', () => {
	test.use({ viewport: { width: 375, height: 812 } });

	test('More in the bottom bar opens the sheet, and Escape closes it', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.goto('/dashboard');

		await page
			.getByRole('navigation', { name: 'Main' })
			.getByRole('button', { name: 'More' })
			.click();
		const sheet = page.getByRole('dialog', { name: 'More' });
		await expect(sheet).toBeVisible();
		await expect(sheet.getByRole('link', { name: 'Settings' })).toBeVisible();

		await page.keyboard.press('Escape');
		await expect(sheet).toBeHidden();
	});
});
