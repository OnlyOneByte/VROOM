import { type Page, expect, test } from '@playwright/test';
import {
	BACKEND_EXPENSES,
	E2E_USER,
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	mockApi
} from './support/mock-api';
import { mockAnalytics } from './support/mock-analytics';

const splitLeg = (id: string, vehicleId: string, expenseAmount: number) => ({
	id,
	vehicleId,
	userId: E2E_USER.id,
	category: 'maintenance',
	expenseAmount,
	date: '2024-03-12T12:00:00.000Z',
	description: 'Shared detailing',
	tags: [],
	groupId: 'group-detailing',
	groupTotal: 250,
	splitMethod: 'absolute',
	createdAt: '2024-03-12T12:00:00.000Z',
	updatedAt: '2024-03-12T12:00:00.000Z'
});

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

	test('Analytics Per-vehicle keeps the picked car after leaving and coming back', async ({
		page
	}) => {
		await mockAnalytics(page);
		await page.goto('/vehicles');
		await followInAppLink(page, '/analytics?tab=per-vehicle');
		const cars = page.getByRole('group', { name: 'Car' });
		const second = cars.getByRole('button').nth(1);
		await second.click();
		await expect(second).toHaveAttribute('aria-pressed', 'true');
		const pickedName = await second.textContent();

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		const back = page.getByRole('group', { name: 'Car' }).getByRole('button', { pressed: true });
		await expect(back).toHaveText(pickedName ?? '');
	});

	test('Analytics Per-vehicle keeps the picked car over the Cars filter on Back', async ({
		page
	}) => {
		await mockAnalytics(page);
		await page.goto('/vehicles');
		await followInAppLink(
			page,
			`/analytics?tab=per-vehicle&cars=${VEHICLE_CAMRY.id},${VEHICLE_CIVIC.id}`
		);
		const cars = page.getByRole('group', { name: 'Car' });
		await expect(cars.getByRole('button', { pressed: true })).toHaveCount(1);
		const other = cars.getByRole('button', { pressed: false }).first();
		const pickedName = await other.textContent();
		await other.click();
		await expect(cars.getByRole('button', { pressed: true })).toHaveText(pickedName ?? '');

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		const back = page.getByRole('group', { name: 'Car' }).getByRole('button', { pressed: true });
		await expect(back).toHaveText(pickedName ?? '');
	});

	test('Analytics: a chart switched to its table stays a table on Back', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/vehicles');
		await followInAppLink(page, '/analytics?split=none');
		const toggle = page.getByRole('group', { name: /^Show .+ as$/ }).first();
		const name = await toggle.getAttribute('aria-label');
		await toggle.getByRole('button', { name: 'Table' }).click();
		await expect(toggle.getByRole('button', { name: 'Table' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		const back = page.getByRole('group', { name: name ?? '' });
		await expect(back.getByRole('button', { name: 'Table' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
	});

	test('Expenses: the page and filters survive leaving and coming back', async ({ page }) => {
		const expenses = Array.from({ length: 30 }, (_, i) => ({
			...BACKEND_EXPENSES[0],
			id: `expense-${i}`,
			description: `Fill-up ${i}`
		}));
		await mockApi(page, { expenses });
		const offsets: string[] = [];
		page.on('request', request => {
			const url = new URL(request.url());
			if (url.pathname === '/api/v1/expenses') offsets.push(url.searchParams.get('offset') ?? '');
		});
		await page.goto('/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();

		await followInAppLink(page, '/expenses?category=fuel');
		await page.getByRole('button', { name: 'Next' }).click();
		await expect(page).toHaveURL(/\/expenses\?category=fuel&page=2$/);

		await followInAppLink(page, `/vehicles/${VEHICLE_CAMRY.id}`);
		await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
		offsets.length = 0;

		await page.goBack();
		await expect(page).toHaveURL(/\/expenses\?category=fuel&page=2$/);
		await expect.poll(() => offsets).toContain('20');
		await page.goBack();
		await expect(page).toHaveURL(/\/vehicles$/);
	});

	test("a car's Odometer tab keeps its page after leaving and coming back", async ({ page }) => {
		await mockApi(page);
		const readings = Array.from({ length: 30 }, (_, i) => ({
			odometer: 44_000 - i * 300,
			recordedAt: new Date(Date.UTC(2026, 10, 30 - i)).toISOString(),
			source: 'manual',
			sourceId: `odo-${i}`,
			note: null
		}));
		await page.route(
			url => /^\/api\/v1\/odometer\/[^/]+\/history$/.test(url.pathname),
			async route => {
				const params = new URL(route.request().url()).searchParams;
				const limit = Number(params.get('limit') ?? 20);
				const offset = Number(params.get('offset') ?? 0);
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						success: true,
						data: readings.slice(offset, offset + limit),
						pagination: { totalCount: readings.length, limit, offset, hasMore: false }
					})
				});
			}
		);
		await page.goto('/vehicles');
		await followInAppLink(page, `/vehicles/${VEHICLE_CAMRY.id}?tab=odometer`);
		await page.getByRole('button', { name: 'Next' }).click();
		await expect(page.getByText('Page 2 of 2')).toBeVisible();
		await page.getByText('Page 2 of 2').scrollIntoViewIfNeeded();
		const where = await page.evaluate(() => window.scrollY);
		expect(where).toBeGreaterThan(200);

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		await expect(page.getByText('Page 2 of 2')).toBeVisible();
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(where - 40);
		await expect(page.getByText('Page 2 of 2')).toBeInViewport();
	});

	test("a car's Expenses tab keeps its page after leaving and coming back", async ({ page }) => {
		const expenses = Array.from({ length: 30 }, (_, i) => ({
			...BACKEND_EXPENSES[0],
			id: `expense-${i}`,
			description: `Fill-up ${i}`
		}));
		await mockApi(page, { expenses });
		const offsets: string[] = [];
		page.on('request', request => {
			const url = new URL(request.url());
			if (url.pathname === '/api/v1/expenses') offsets.push(url.searchParams.get('offset') ?? '');
		});
		await page.goto('/vehicles');
		await followInAppLink(page, `/vehicles/${VEHICLE_CAMRY.id}?tab=expenses`);
		await page.getByRole('button', { name: 'Next' }).click();
		await expect(page).toHaveURL(/\?tab=expenses&page=2$/);

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		offsets.length = 0;

		await page.goBack();
		await expect(page).toHaveURL(/\?tab=expenses&page=2$/);
		await expect(page.getByRole('tab', { name: /Expenses/ })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		await expect.poll(() => offsets).toContain('20');
	});

	test('the Dashboard keeps its period after leaving and coming back', async ({ page }) => {
		await mockApi(page);
		await page.goto('/vehicles');
		await followInAppLink(page, '/dashboard');
		const trigger = page.getByRole('combobox', { name: /^Period:/ });
		await trigger.click();
		await page.getByRole('option').nth(2).click();
		await expect(page).toHaveURL(/\/dashboard\?period=90d$/);
		const chosen = await trigger.getAttribute('aria-label');

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		await expect(page).toHaveURL(/\/dashboard\?period=90d$/);
		await expect(page.getByRole('combobox', { name: /^Period:/ })).toHaveAttribute(
			'aria-label',
			chosen ?? ''
		);
	});

	test('Expenses: an open split group is still open after leaving and coming back', async ({
		page
	}) => {
		await mockApi(page, {
			expenses: [
				...BACKEND_EXPENSES,
				splitLeg('split-camry', VEHICLE_CAMRY.id, 150),
				splitLeg('split-civic', VEHICLE_CIVIC.id, 100)
			]
		});
		await page.goto('/vehicles');
		await followInAppLink(page, '/expenses');
		const group = page.getByRole('button', { name: /Shared detailing/ });
		await group.click();
		await expect(group).toHaveAttribute('aria-expanded', 'true');

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		await expect(page.getByRole('button', { name: /Shared detailing/ })).toHaveAttribute(
			'aria-expanded',
			'true'
		);
	});

	test('Settings › Account keeps a display name being typed after leaving and coming back', async ({
		page
	}) => {
		await mockApi(page);
		await page.goto('/vehicles');
		await followInAppLink(page, '/settings/account');
		await page.getByRole('button', { name: 'Edit display name' }).click();
		await page.getByRole('textbox', { name: 'Display name' }).fill('Ada King');

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		await expect(page.getByRole('textbox', { name: 'Display name' })).toHaveValue('Ada King');
	});

	test('editing an expense keeps unsaved changes after leaving and coming back', async ({
		page
	}) => {
		await mockApi(page);
		await page.goto('/vehicles');
		await followInAppLink(page, '/expenses/expense-maint/edit?returnTo=/expenses');
		const amount = page.getByLabel('Amount *');
		await expect(amount).not.toHaveValue('');
		await amount.fill('120.00');

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		await expect(page.getByTestId('expense-edit-header')).toBeVisible();
		await expect(page.getByLabel('Amount *')).toHaveValue('120.00');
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
