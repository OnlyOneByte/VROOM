import { type Page, expect, test } from '@playwright/test';
import { VEHICLE_CAMRY, addSessionCookie, mockApi } from './support/mock-api';

const TRIP_COUNT = 150;
const TRIPS = Array.from({ length: TRIP_COUNT }, (_, i) => ({
	id: `trip-${i}`,
	vehicleId: VEHICLE_CAMRY.id,
	startOdometer: 40_000 + i * 10,
	endOdometer: 40_000 + i * 10 + 8,
	purpose: 'business',
	tripDate: `2026-${String((i % 11) + 1).padStart(2, '0')}-10`,
	startLocation: `Office ${i}`,
	endLocation: `Client ${i}`,
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z'
}));

async function mockSlowTrips(page: Page) {
	await page.route(
		url => url.pathname === '/api/v1/trips',
		async route => {
			const params = new URL(route.request().url()).searchParams;
			const limit = Number(params.get('limit') ?? 100);
			const offset = Number(params.get('offset') ?? 0);
			await new Promise(done => setTimeout(done, 600));
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					success: true,
					data: TRIPS.slice(offset, offset + limit),
					pagination: {
						totalCount: TRIP_COUNT,
						limit,
						offset,
						hasMore: offset + limit < TRIP_COUNT
					}
				})
			});
		}
	);
}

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

test.describe('Scroll on Back', () => {
	test.use({ viewport: { width: 1280, height: 800 } });

	test.beforeEach(async ({ context, page }) => {
		await addSessionCookie(context);
		await mockApi(page);
		await mockSlowTrips(page);
	});

	test('Back to a list that loads late, after Load more, returns to the same rows and place', async ({
		page
	}) => {
		await page.goto('/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await followInAppLink(page, '/trips');
		await expect(page.getByTestId('trip-card-trip-0')).toBeVisible();
		await page.getByRole('button', { name: 'Load more trips' }).click();
		await page.getByTestId('trip-card-trip-140').scrollIntoViewIfNeeded();
		const where = await page.evaluate(() => window.scrollY);
		expect(where).toBeGreaterThan(2000);

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();

		await page.goBack();
		await expect(page.getByTestId('trip-card-trip-149')).toBeAttached();
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(where - 40);
		expect(await page.evaluate(() => window.scrollY)).toBeLessThan(where + 40);
		await expect(page.getByTestId('trip-card-trip-140')).toBeInViewport();
	});

	test('a fresh visit still opens at the top, with the first page only', async ({ page }) => {
		await page.goto('/vehicles');
		await followInAppLink(page, '/trips');
		await expect(page.getByTestId('trip-card-trip-0')).toBeVisible();
		await expect(page.getByTestId('trip-card-trip-100')).toHaveCount(0);
		expect(await page.evaluate(() => window.scrollY)).toBe(0);
	});

	test("Back to a car's Trips tab brings back the loaded trips and the place", async ({ page }) => {
		await page.goto('/vehicles');
		await followInAppLink(page, `/vehicles/${VEHICLE_CAMRY.id}?tab=trips`);
		const trips = page.getByTestId('vehicle-trips');
		await expect(trips.getByText('Office 0 → Client 0')).toBeVisible();
		await trips.getByRole('button', { name: 'Load more trips' }).click();
		const row = trips.getByText('Office 140 → Client 140');
		await row.scrollIntoViewIfNeeded();
		const where = await page.evaluate(() => window.scrollY);

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();

		await page.goBack();
		await expect(trips.getByText('Office 149 → Client 149')).toBeAttached();
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(where - 40);
		await expect(row).toBeInViewport();
	});
});
