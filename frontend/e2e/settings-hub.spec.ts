import { expect, test } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';

test.describe('Settings hub', () => {
	test.beforeEach(async ({ context, page }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test.describe('on a phone', () => {
		test.use({ viewport: { width: 375, height: 812 } });

		test('the hub lists the sections, a section opens on its own page, and Back returns', async ({
			page
		}) => {
			await page.goto('/settings');
			const sections = page.getByRole('navigation', { name: 'Settings sections' });
			await expect(sections.getByRole('link', { name: /^Look and units/ })).toBeVisible();

			await sections.getByRole('link', { name: /^Your data/ }).click();
			await expect(page).toHaveURL(/\/settings\/data$/);
			await expect(page.getByRole('heading', { level: 1, name: 'Your data' })).toBeVisible();
			await expect(sections).toBeHidden();

			await page.goBack();
			await expect(page).toHaveURL(/\/settings$/);
			await expect(sections.getByRole('link', { name: /^Your data/ })).toBeVisible();
		});

		test('search finds a setting, Enter lands on it, and Back brings the search back', async ({
			page
		}) => {
			await page.goto('/settings');
			const search = page.getByRole('combobox', { name: 'Search settings' });
			await search.fill('currency');
			await expect(page.getByRole('option', { name: /Currency/ })).toBeVisible();
			await expect(page).toHaveURL(/\/settings\?q=currency$/);

			await search.press('Enter');
			await expect(page).toHaveURL(/\/settings\/display#currency$/);
			await expect(page.locator('#currency')).toBeFocused();

			await page.goBack();
			await expect(page).toHaveURL(/\/settings\?q=currency$/);
			await expect(search).toHaveValue('currency');
			await expect(page.getByRole('option', { name: /Currency/ })).toBeVisible();
		});
	});

	test.describe('on a desktop', () => {
		test.use({ viewport: { width: 1280, height: 900 } });

		test('the section list stays beside the open section and marks it', async ({ page }) => {
			await page.goto('/settings');
			const sections = page.getByRole('navigation', { name: 'Settings sections' });
			await expect(page.getByRole('heading', { level: 2, name: 'Look and units' })).toBeVisible();

			await sections.getByRole('link', { name: /^Connections/ }).click();
			await expect(page).toHaveURL(/\/settings\/connections$/);
			await expect(sections).toBeVisible();
			await expect(sections.getByRole('link', { name: /^Connections/ })).toHaveAttribute(
				'aria-current',
				'page'
			);
			await expect(page.getByRole('button', { name: 'Back to Settings' })).toHaveCount(0);
		});
	});
});
