import { test, expect } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';

test.describe("The vehicle page's More actions menu on a phone", () => {
	test.use({ viewport: { width: 375, height: 812 } });

	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.goto('/vehicles/vehicle-camry');
	});

	test('opens on the first press, closes on the next, and Escape returns focus', async ({
		page
	}) => {
		const more = page.getByRole('button', { name: 'More actions' });
		const menu = page.getByRole('dialog', { name: 'Vehicle actions' });

		await more.click();
		await expect(menu).toBeVisible();
		await expect(menu.getByRole('link', { name: 'Edit' })).toBeVisible();
		await expect(more).toHaveAttribute('aria-expanded', 'true');

		await more.click({ delay: 100 });
		await expect(menu).toBeHidden();
		await expect(more).toHaveAttribute('aria-expanded', 'false');

		await more.click();
		await expect(menu).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(menu).toBeHidden();
		await expect(more).toBeFocused();
	});

	test('Share in the menu closes it and opens the share dialog', async ({ page }) => {
		await page.getByRole('button', { name: 'More actions' }).click();
		const menu = page.getByRole('dialog', { name: 'Vehicle actions' });
		await menu.getByRole('button', { name: 'Share' }).click();

		await expect(menu).toBeHidden();
		await expect(page.getByRole('dialog')).toBeVisible();
	});
});
