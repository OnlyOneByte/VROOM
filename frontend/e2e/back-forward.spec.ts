import { type Page, expect, test } from '@playwright/test';
import { VEHICLE_CAMRY, addSessionCookie, mockApi } from './support/mock-api';
import { mockAnalytics } from './support/mock-analytics';

async function followInAppLink(page: Page, href: string) {
	await page.evaluate(target => {
		const link = document.createElement('a');
		link.href = target;
		link.textContent = 'In-app link';
		link.addEventListener('click', () => queueMicrotask(() => link.remove()));
		document.body.append(link);
	}, href);
	await page.getByRole('link', { name: 'In-app link' }).dispatchEvent('click');
}

test.describe('Back and Forward', () => {
	test.use({ viewport: { width: 1280, height: 900 } });

	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	test('the car page: Back leaves the page instead of stepping through tabs, Forward reopens the tab', async ({
		page
	}) => {
		await mockApi(page);
		await page.goto('/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();

		await followInAppLink(page, `/vehicles/${VEHICLE_CAMRY.id}`);
		await page.getByRole('tab', { name: 'Odometer' }).click();
		await expect(page).toHaveURL(/\?tab=odometer$/);
		await page.getByRole('tab', { name: 'Trips' }).click();
		await expect(page).toHaveURL(/\?tab=trips$/);

		await page.goBack();
		await expect(page).toHaveURL(/\/vehicles$/);

		await page.goForward();
		await expect(page).toHaveURL(/\?tab=trips$/);
		await expect(page.getByRole('tab', { name: 'Trips' })).toHaveAttribute('aria-selected', 'true');
	});

	test('Analytics: the tab and filters survive leaving and coming back', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();

		await followInAppLink(page, '/analytics');
		await page.getByRole('tab', { name: 'Cross-vehicle', exact: true }).click();
		await expect(page).toHaveURL(/tab=cross-vehicle/);
		await page.getByRole('button', { name: /12 months/ }).click();
		await page.getByRole('radio', { name: 'Year to date' }).click();
		await expect(page).toHaveURL(/range=ytd/);

		await followInAppLink(page, `/vehicles/${VEHICLE_CAMRY.id}`);
		await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();

		await page.goBack();
		await expect(page).toHaveURL(/\/analytics\?(?=.*tab=cross-vehicle)(?=.*range=ytd)/);
		await expect(page.getByRole('tab', { name: 'Cross-vehicle', exact: true })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		await expect(page.getByRole('button', { name: /Year to date/ })).toBeVisible();

		await page.goBack();
		await expect(page).toHaveURL(/\/vehicles$/);
	});

	test('Analytics: a link to plain /analytics opens Explore, matching the URL', async ({
		page
	}) => {
		await mockAnalytics(page);
		await page.goto('/analytics?tab=cross-vehicle');
		await expect(page.getByRole('tab', { name: 'Cross-vehicle', exact: true })).toHaveAttribute(
			'aria-selected',
			'true'
		);

		await followInAppLink(page, '/analytics');
		await expect(page).toHaveURL(/\/analytics$/);
		await expect(page.getByRole('tab', { name: 'Explore', exact: true })).toHaveAttribute(
			'aria-selected',
			'true'
		);
	});
});
