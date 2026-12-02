import { test, expect } from '@playwright/test';
import {
	E2E_USER,
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	fulfillPage,
	mockApi
} from './support/mock-api';
import { mockChartData, mockFinancedVehicle } from './support/chart-fixtures';

test.describe('Fleet overview', () => {
	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	test('a fleet-less dashboard invites the first vehicle', async ({ page }) => {
		await mockApi(page, { vehicles: [], expenses: [] });

		await page.goto('/dashboard');

		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
		await expect(page.getByRole('heading', { name: 'Add your first vehicle' })).toBeVisible();
		await expect(page.getByRole('link', { name: 'Add a vehicle' })).toBeVisible();
	});

	test('the dashboard lists the fleet and links each vehicle to its page', async ({ page }) => {
		await mockApi(page);

		await page.goto('/dashboard');

		const camryLink = page.getByRole('link', { name: VEHICLE_CAMRY.nickname });
		await expect(camryLink).toBeVisible();
		await expect(camryLink).toHaveAttribute('href', `/vehicles/${VEHICLE_CAMRY.id}`);
		await expect(page.getByText('2020 Toyota Camry')).toBeVisible();

		await expect(page.getByRole('link', { name: '2019 Honda Civic' })).toHaveAttribute(
			'href',
			`/vehicles/${VEHICLE_CIVIC.id}`
		);
	});

	test('the Garage tab lists the fleet and opens a vehicle', async ({ page }) => {
		await mockApi(page);

		await page.goto('/dashboard');
		await page
			.getByRole('navigation', { name: 'Main' })
			.getByRole('link', { name: 'Garage' })
			.click();

		await expect(page).toHaveURL(/\/vehicles$/);
		await expect(page.getByRole('heading', { level: 1, name: /vehicles?$/ })).toBeVisible();
		const camry = page.getByRole('link', { name: VEHICLE_CAMRY.nickname });
		await expect(camry).toHaveAttribute('href', `/vehicles/${VEHICLE_CAMRY.id}`);
		await camry.click();
		await expect(page).toHaveURL(new RegExp(`/vehicles/${VEHICLE_CAMRY.id}$`));
	});

	test('a financed vehicle is badged as financed', async ({ page }) => {
		await mockApi(page, {
			vehicles: [
				{
					...VEHICLE_CAMRY,
					financing: {
						id: 'financing-1',
						vehicleId: VEHICLE_CAMRY.id,
						financingType: 'loan',
						provider: 'Example Credit Union',
						originalAmount: 40000,
						apr: 4.5,
						termMonths: 60,
						startDate: '2023-01-01T12:00:00.000Z',
						paymentAmount: 745.5,
						paymentFrequency: 'monthly',
						isActive: true,
						createdAt: '2023-01-01T12:00:00.000Z',
						updatedAt: '2023-01-01T12:00:00.000Z'
					}
				}
			]
		});

		await page.goto('/dashboard');

		await expect(page.getByText('Financed')).toBeVisible();
	});

	test('the Finance tab fits a 375px phone without scrolling sideways', async ({ page }) => {
		await mockApi(page);
		await mockChartData(page);
		await mockFinancedVehicle(page);
		const paid = Array.from({ length: 23 }, (_, i) => ({
			id: `loan-payment-${i + 1}`,
			vehicleId: VEHICLE_CAMRY.id,
			userId: E2E_USER.id,
			category: 'financial',
			expenseAmount: 745.5,
			date: new Date(Date.UTC(2023, i, 15, 12)).toISOString(),
			description: 'Loan payment',
			tags: ['financing'],
			createdAt: '2023-01-01T12:00:00.000Z',
			updatedAt: '2023-01-01T12:00:00.000Z'
		}));
		await page.route(
			url =>
				url.pathname === '/api/v1/expenses' && url.searchParams.get('category') === 'financial',
			route => fulfillPage(route, paid)
		);
		await page.route(
			url => url.pathname === '/api/v1/financing/financing-1/payments',
			route =>
				fulfillData(
					route,
					paid.map((expense, i) => ({
						paymentNumber: i + 1,
						expenseId: expense.id,
						principalAmount: 600,
						interestAmount: 145.5,
						remainingBalance: 40000 - 600 * (i + 1)
					}))
				)
		);
		await page.setViewportSize({ width: 375, height: 812 });

		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);
		await expect(page.getByText('Payment schedule')).toBeVisible();
		await expect(page.getByRole('region', { name: 'Next payment' })).toBeVisible();
		await page.getByText('Payment schedule').scrollIntoViewIfNeeded();
		await expect(page.getByRole('img', { name: /payment schedule/i })).toBeVisible();

		await page.setViewportSize({ width: 375, height: 700 });
		await page.setViewportSize({ width: 375, height: 812 });
		await page.evaluate(
			() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
		);
		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth
		);
		expect(overflow).toBeLessThanOrEqual(1);
	});
});

test.describe('Adding a vehicle', () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page, { vehicles: [], expenses: [] });
	});

	test('the create form is reachable from the dashboard', async ({ page }) => {
		await page.goto('/dashboard');

		await expect(async () => {
			if (!/\/vehicles\/new$/.test(page.url())) {
				await page.getByRole('link', { name: 'Add a vehicle' }).click();
			}
			expect(page.url()).toMatch(/\/vehicles\/new$/);
		}).toPass({ timeout: 20_000, intervals: [300, 1000, 2000] });

		await expect(page.getByRole('heading', { name: 'Add a vehicle' })).toBeVisible();
		await expect(page.getByLabel('Make', { exact: true })).toBeVisible();
		await expect(page.getByLabel('Model', { exact: true })).toBeVisible();
		await expect(page.getByLabel('Year', { exact: true })).toBeVisible();
	});

	test('submitting an empty form reports the missing required fields', async ({ page }) => {
		let posted = false;
		await page.route(
			url => url.pathname === '/api/v1/vehicles',
			async route => {
				if (route.request().method() === 'POST') posted = true;
				await route.fallback();
			}
		);

		await page.goto('/vehicles/new');
		await page.getByRole('button', { name: 'Save vehicle' }).click();

		await expect(page.getByText('Make is required')).toBeVisible();
		await expect(page.getByText('Model is required')).toBeVisible();
		expect(posted).toBe(false);
	});

	test('a filled form POSTs the vehicle and lands on the new vehicle', async ({ page }) => {
		await page.goto('/vehicles/new');

		await page.getByLabel('Make', { exact: true }).fill('Tesla');
		await page.getByLabel('Model', { exact: true }).fill('Model 3');
		await page.getByLabel('Year', { exact: true }).fill('2023');
		await page.getByLabel('Plate (optional)').fill('TESLA1');

		const postRequest = page.waitForRequest(
			request =>
				new URL(request.url()).pathname === '/api/v1/vehicles' && request.method() === 'POST'
		);
		await page.getByRole('button', { name: 'Save vehicle' }).click();

		const body = (await postRequest).postDataJSON();
		expect(body).toMatchObject({ make: 'Tesla', model: 'Model 3', year: 2023 });

		await expect(page.getByText('Vehicle added successfully!')).toBeVisible();
		await expect(page).toHaveURL(/\/vehicles\/vehicle-created$/);
	});
});
