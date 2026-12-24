import { test, expect, type Page } from '@playwright/test';
import {
	E2E_USER,
	SETTINGS,
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	fulfillPage,
	fulfillVehicles,
	mockApi,
	vehicleRules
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

	test("picking a car on the dashboard's fleet opens that car's page, not the other's", async ({
		page
	}) => {
		await mockApi(page);
		const vehicleRequests: string[] = [];
		await page.route(
			url => /^\/api\/v1\/vehicles\/[^/]+$/.test(url.pathname),
			route => {
				vehicleRequests.push(new URL(route.request().url()).pathname);
				return route.fallback();
			}
		);

		await page.goto('/dashboard');
		await page.getByRole('link', { name: '2019 Honda Civic' }).click();

		await expect(page).toHaveURL(new RegExp(`/vehicles/${VEHICLE_CIVIC.id}$`));
		await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Honda Civic/);
		await expect(page.getByText(VEHICLE_CIVIC.licensePlate)).toBeVisible();
		await expect(page.getByText(VEHICLE_CAMRY.nickname)).toHaveCount(0);
		await expect.poll(() => vehicleRequests).toContain(`/api/v1/vehicles/${VEHICLE_CIVIC.id}`);
		expect(vehicleRequests).not.toContain(`/api/v1/vehicles/${VEHICLE_CAMRY.id}`);
	});

	test('the Garage tab lists the fleet and opens a vehicle', async ({ page }) => {
		await mockApi(page);

		await page.goto('/dashboard');
		await page
			.getByRole('navigation', { name: 'Main' })
			.getByRole('link', { name: 'Garage' })
			.click();

		await expect(page).toHaveURL(/\/vehicles$/);
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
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
		await expect(page.getByLabel('Make *', { exact: true })).toBeVisible();
		await expect(page.getByLabel('Model *', { exact: true })).toBeVisible();
		await expect(page.getByLabel('Year *', { exact: true })).toBeVisible();
		await expect(page.getByLabel('Odometer today *', { exact: true })).toBeVisible();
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

		await page.getByLabel('Make *', { exact: true }).fill('Tesla');
		await page.getByLabel('Model *', { exact: true }).fill('Model 3');
		await page.getByLabel('Year *', { exact: true }).fill('2023');
		await page.getByLabel('Odometer today *', { exact: true }).fill('12000');
		await page.getByRole('button', { name: /More details/ }).click();
		await page.getByLabel('Plate (optional)').fill('TESLA1');

		const postRequest = page.waitForRequest(
			request =>
				new URL(request.url()).pathname === '/api/v1/vehicles' && request.method() === 'POST'
		);
		await page.getByRole('button', { name: 'Save vehicle' }).click();

		const posted = await postRequest;
		expect(posted.postDataJSON()).toMatchObject({
			make: 'Tesla',
			model: 'Model 3',
			year: 2023,
			initialMileage: 12000,
			licensePlate: 'TESLA1'
		});
		const reply = (await (await posted.response())?.json()) as { data: Record<string, unknown> };
		expect(reply.data).toMatchObject({
			id: 'vehicle-created',
			userId: E2E_USER.id,
			make: 'Tesla',
			model: 'Model 3',
			year: 2023,
			vehicleType: expect.stringMatching(/^(gas|electric|hybrid)$/),
			vehicleKind: expect.any(String),
			unitPreferences: expect.objectContaining({ distanceUnit: expect.any(String) }),
			ownerCurrency: SETTINGS.currencyUnit
		});

		await expect(page.getByText('Vehicle added successfully!')).toBeVisible();
		await expect(page).toHaveURL(/\/vehicles\/vehicle-created$/);
	});
});

const ARCHIVED_RULES = vehicleRules(
	'vehicle.read',
	'vehicle.community.read',
	'vehicle.driver_stats.read',
	'vehicle.driver_stats.read_own',
	'vehicle.expense.read',
	'vehicle.financing.read',
	'vehicle.insurance.read',
	'vehicle.odometer.read',
	'vehicle.photo.read',
	'vehicle.reminder.read',
	'vehicle.share.read',
	'vehicle.trip.read',
	'vehicle.archive',
	'vehicle.delete',
	'vehicle.share.manage'
);

async function mockArchiving(page: Page) {
	const sent: unknown[] = [];
	let sale: Record<string, unknown> | null = null;
	const archivedCamry = () => ({
		...VEHICLE_CAMRY,
		...sale,
		archivedAt: '2026-11-20T12:00:00.000Z',
		ownerCurrency: 'USD'
	});
	const camry = () => (sale ? { ...archivedCamry(), rules: ARCHIVED_RULES } : VEHICLE_CAMRY);
	await page.route(
		url => url.pathname === '/api/v1/vehicles',
		route =>
			route.request().method() === 'GET'
				? fulfillVehicles(route, [camry(), VEHICLE_CIVIC])
				: route.fallback()
	);
	await page.route(
		url => url.pathname === `/api/v1/vehicles/${VEHICLE_CAMRY.id}`,
		route => fulfillData(route, camry())
	);
	await page.route(
		url => url.pathname === `/api/v1/vehicles/${VEHICLE_CAMRY.id}/archive`,
		route => {
			if (route.request().method() === 'PUT') {
				const body = route.request().postDataJSON() as Record<string, unknown>;
				sent.push(body);
				sale = { soldAt: body['soldAt'], salePrice: body['salePrice'], archiveNote: body['note'] };
				return fulfillData(route, archivedCamry());
			}
			sale = null;
			return fulfillData(route, { ...VEHICLE_CAMRY, ownerCurrency: 'USD' });
		}
	);
	return sent;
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

test.describe('Archiving a sold car', () => {
	test.use({ viewport: { width: 1280, height: 900 } });

	test('archived as sold it leaves the garage, reads only, and unarchive brings it back', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await page.clock.setFixedTime(new Date(2026, 10, 20, 12));
		await mockApi(page);
		const sent = await mockArchiving(page);
		const main = page.getByRole('main');
		const addExpense = page.getByRole('link', { name: 'Add expense' });

		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}`);
		await expect(main.getByRole('link', { name: 'Edit' })).toBeVisible();
		await expect(addExpense).toHaveAttribute('href', /vehicleId=vehicle-camry/);
		await page.getByRole('button', { name: 'Archive', exact: true }).click();

		const dialog = page.getByRole('dialog', { name: 'Archive Daily Driver?' });
		await expect(dialog.getByLabel('Sale date *')).toContainText('November 20, 2026');
		await dialog.getByLabel('Sale price (optional)').fill('12500');
		await dialog.getByLabel('Note (optional)').fill('Sold to a neighbour');
		await dialog.getByRole('button', { name: 'Archive vehicle' }).click();

		await expect.poll(() => sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ salePrice: 12500, note: 'Sold to a neighbour' });
		expect(String((sent[0] as { soldAt: string }).soldAt)).toMatch(/^2026-11-20/);
		const notice = page.getByTestId('vehicle-archived-notice');
		await expect(notice).toContainText('Archived on Nov 20, 2026');
		await expect(notice).toContainText('Sold on Nov 20, 2026 for $12,500.00');
		await expect(notice).toContainText('Sold to a neighbour');
		await expect(main.getByRole('link', { name: 'Edit' })).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Archive', exact: true })).toHaveCount(0);
		await expect(addExpense).toHaveAttribute('href', '/expenses/new');

		await page
			.getByRole('navigation', { name: 'Main' })
			.getByRole('link', { name: 'Garage' })
			.click();
		await expect(page.getByRole('list', { name: 'Your vehicles' })).toContainText('Honda Civic');
		await expect(page.getByRole('list', { name: 'Your vehicles' })).not.toContainText(
			'Daily Driver'
		);
		await page.getByRole('heading', { name: 'Archived (1)' }).click();
		const archived = page.getByRole('list', { name: 'Archived vehicles' });
		await expect(archived).toContainText('Sold Nov 20, 2026');
		await archived.getByRole('link', { name: 'Daily Driver' }).click();

		await notice.getByRole('button', { name: 'Unarchive' }).click();
		await expect(page.getByText('Daily Driver is back in your garage.')).toBeVisible();
		await expect(notice).toHaveCount(0);
		await expect(main.getByRole('link', { name: 'Edit' })).toBeVisible();
		await expect(addExpense).toHaveAttribute('href', /vehicleId=vehicle-camry/);

		await page
			.getByRole('navigation', { name: 'Main' })
			.getByRole('link', { name: 'Garage' })
			.click();
		await expect(page.getByRole('list', { name: 'Your vehicles' })).toContainText('Daily Driver');
		await expect(page.getByTestId('garage-archived')).toHaveCount(0);
	});
});

test.describe('Moving around the car page', () => {
	test.use({ viewport: { width: 1280, height: 900 } });

	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test('a ?tab= link opens that tab, and a link to another car shows that car', async ({
		page
	}) => {
		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}`);
		await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		await expect(page).toHaveTitle(/^Daily Driver/);
		await page.evaluate(() => Object.assign(window, { e2eSamePage: true }));

		await followInAppLink(page, `/vehicles/${VEHICLE_CAMRY.id}?tab=trips`);
		await expect(page).toHaveURL(/\?tab=trips$/);
		await expect(page.getByRole('tab', { name: 'Trips' })).toHaveAttribute('aria-selected', 'true');

		await followInAppLink(page, `/vehicles/${VEHICLE_CIVIC.id}`);
		await expect(page).toHaveTitle(/Honda Civic/);
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Honda Civic');
		await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		await expect(page.getByRole('link', { name: 'Add expense' })).toHaveAttribute(
			'href',
			/vehicleId=vehicle-civic/
		);
		expect(await page.evaluate(() => 'e2eSamePage' in window)).toBe(true);
	});

	test("Add expense on a car's page opens the form with that car picked", async ({ page }) => {
		await page.goto(`/vehicles/${VEHICLE_CIVIC.id}`);
		const addExpense = page.getByRole('link', { name: 'Add expense' });
		await expect(addExpense).toHaveAttribute('href', /vehicleId=vehicle-civic/);
		await addExpense.click();

		await expect(page).toHaveURL(/\/expenses\/new\?vehicleId=vehicle-civic&returnTo=/);
		await expect(page.getByLabel('Vehicle *')).toContainText('Honda Civic');
	});
});
