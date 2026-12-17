import { type Page, expect, test } from '@playwright/test';
import { VEHICLE_CAMRY, VEHICLE_CIVIC, addSessionCookie, fulfillData } from './support/mock-api';
import { MOCK_YEAR, mockAnalytics, queryPayload } from './support/mock-analytics';
import { mockChartData } from './support/chart-fixtures';

function recordRequests(page: Page, path: string) {
	const seen: URLSearchParams[] = [];
	page.on('request', request => {
		const url = new URL(request.url());
		if (url.pathname === `/api/v1${path}`) seen.push(url.searchParams);
	});
	return seen;
}

async function failOnce(page: Page, path: string) {
	let failures = 0;
	await page.route(
		url => url.pathname === `/api/v1${path}`,
		route => {
			if (failures > 0) return route.fallback();
			failures += 1;
			return route.fulfill({
				status: 500,
				contentType: 'application/json',
				body: JSON.stringify({ success: false, error: { message: 'Server error' } })
			});
		}
	);
}

async function openAnalytics(page: Page) {
	await mockAnalytics(page);
	await mockChartData(page);
}

async function openTab(page: Page, tab: string, slug: string) {
	await page.goto('/analytics');
	await page.getByRole('tab', { name: tab, exact: true }).click();
	await expect(page.getByRole('tab', { name: tab, exact: true })).toHaveAttribute(
		'aria-selected',
		'true'
	);
	await expect(page).toHaveURL(new RegExp(`[?&]tab=${slug}\\b`));
	return page.getByRole('tabpanel', { name: tab });
}

test.describe('Analytics tabs', () => {
	test.use({ viewport: { width: 1280, height: 900 } });

	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	test.describe('Cross-vehicle', () => {
		test('compares the cars and lists loans and insurance from their endpoints', async ({
			page
		}) => {
			await openAnalytics(page);
			const crossVehicle = recordRequests(page, '/analytics/cross-vehicle');
			const financing = recordRequests(page, '/analytics/financing');
			const insurance = recordRequests(page, '/analytics/insurance');

			const panel = await openTab(page, 'Cross-vehicle', 'cross-vehicle');

			const overview = panel.getByRole('region', { name: 'Cross-vehicle overview' });
			await expect(overview).toContainText('2020 Toyota Camry is cheapest to run');
			await expect(overview).toContainText('2019 Honda Civic costs the most per mile all in');
			const running = overview.getByRole('list', { name: /^Running cost per mi/ });
			await expect(running.getByRole('listitem')).toHaveText([
				'2019 Honda Civic $200.00/mi',
				'2020 Toyota Camry $100.00/mi'
			]);
			const money = overview.getByRole('table', { name: 'Where the money went, all time' });
			await expect(money.getByRole('row', { name: /^Fuel & charging/ })).toHaveText(
				/Fuel & charging\s*\$200\s*\$100/
			);

			const loans = panel.getByRole('region', { name: 'Loans' });
			await expect(loans).toContainText('You pay $745.50 a month on one loan, with $18,200 left');
			await expect(loans.getByRole('link', { name: '2020 Toyota Camry' })).toHaveAttribute(
				'href',
				`/vehicles/${VEHICLE_CAMRY.id}`
			);
			const cover = panel.getByRole('region', { name: 'Insurance' });
			await expect(cover).toContainText(
				'Insurance is $210.00 a month across 2 cars, $2,520 a year'
			);
			await expect(cover.getByRole('listitem')).toHaveCount(2);

			expect(crossVehicle.length).toBeGreaterThan(0);
			expect(financing.length).toBeGreaterThan(0);
			expect(insurance.length).toBeGreaterThan(0);
		});

		test("a chart's Table view lists the cars' totals", async ({ page }) => {
			await openAnalytics(page);
			const panel = await openTab(page, 'Cross-vehicle', 'cross-vehicle');

			const toggle = panel.getByRole('group', { name: 'Show Vehicle cost comparison as' });
			await toggle.scrollIntoViewIfNeeded();
			await toggle.getByRole('button', { name: 'Table' }).click();
			await expect(toggle.getByRole('button', { name: 'Table' })).toHaveAttribute(
				'aria-pressed',
				'true'
			);
			const card = page.locator('[data-chart-card="Vehicle cost comparison"]');
			await expect(card.getByRole('row', { name: /2020 Toyota Camry/ })).toContainText('$1,300');
			await expect(card.getByRole('row', { name: /2019 Honda Civic/ })).toContainText('$870');
		});

		test('a Cars filter in the URL sends that car on the comparison and loan requests', async ({
			page
		}) => {
			await openAnalytics(page);
			const crossVehicle = recordRequests(page, '/analytics/cross-vehicle');
			const financing = recordRequests(page, '/analytics/financing');

			await page.goto(`/analytics?tab=cross-vehicle&cars=${VEHICLE_CIVIC.id}`);
			await expect(page.getByRole('button', { name: /^Cars/ })).toContainText('2019 Honda Civic');
			await expect(page.getByRole('region', { name: 'Loans' })).toBeVisible();

			await expect.poll(() => crossVehicle.at(-1)?.get('vehicleIds')).toBe(VEHICLE_CIVIC.id);
			await expect.poll(() => financing.at(-1)?.get('vehicleIds')).toBe(VEHICLE_CIVIC.id);
		});

		test('a failed load shows an error, and Retry loads the tab', async ({ page }) => {
			await openAnalytics(page);
			await failOnce(page, '/analytics/cross-vehicle');
			const panel = await openTab(page, 'Cross-vehicle', 'cross-vehicle');

			await expect(panel.getByText("Couldn't load cross-vehicle analytics")).toBeVisible();
			await panel.getByRole('button', { name: 'Retry' }).click();
			await expect(panel.getByRole('region', { name: 'Cross-vehicle overview' })).toBeVisible();
			await expect(panel.getByText("Couldn't load cross-vehicle analytics")).toHaveCount(0);
		});
	});

	test.describe('Per-vehicle', () => {
		test('opens on the first car, and picking another car reloads its figures', async ({
			page
		}) => {
			await openAnalytics(page);
			const health = recordRequests(page, '/analytics/vehicle-health');
			const tco = recordRequests(page, '/analytics/vehicle-tco');

			const panel = await openTab(page, 'Per-vehicle', 'per-vehicle');
			const cars = panel.getByRole('group', { name: 'Car' });
			await expect(cars.getByRole('button', { name: VEHICLE_CAMRY.nickname })).toHaveAttribute(
				'aria-pressed',
				'true'
			);
			const camry = panel.getByRole('region', { name: `${VEHICLE_CAMRY.nickname} overview` });
			await expect(camry).toContainText('$300');
			await expect(
				camry.getByRole('list', { name: 'Where the money went, all time' })
			).toContainText('Maintenance $200');
			await expect(panel.getByText('$35,630.00')).toBeVisible();
			await expect(panel.getByRole('progressbar', { name: 'Insurance coverage' })).toBeVisible();
			await expect.poll(() => health.at(-1)?.get('vehicleId')).toBe(VEHICLE_CAMRY.id);
			await expect.poll(() => tco.at(-1)?.get('vehicleId')).toBe(VEHICLE_CAMRY.id);

			await cars.getByRole('button', { name: '2019 Honda Civic' }).click();

			await expect(cars.getByRole('button', { name: '2019 Honda Civic' })).toHaveAttribute(
				'aria-pressed',
				'true'
			);
			await expect(panel.getByRole('region', { name: '2019 Honda Civic overview' })).toBeVisible();
			await expect(camry).toHaveCount(0);
			await expect.poll(() => health.at(-1)?.get('vehicleId')).toBe(VEHICLE_CIVIC.id);
			await expect.poll(() => tco.at(-1)?.get('vehicleId')).toBe(VEHICLE_CIVIC.id);
		});

		test('a failed load shows an error, and Retry loads the car', async ({ page }) => {
			await openAnalytics(page);
			await failOnce(page, '/analytics/vehicle-health');
			const panel = await openTab(page, 'Per-vehicle', 'per-vehicle');

			await expect(panel.getByText("Couldn't load vehicle analytics")).toBeVisible();
			await panel.getByRole('button', { name: 'Retry' }).click();
			await expect(
				panel.getByRole('region', { name: `${VEHICLE_CAMRY.nickname} overview` })
			).toBeVisible();
			await expect(panel.getByText("Couldn't load vehicle analytics")).toHaveCount(0);
		});
	});

	test.describe('Year in review', () => {
		const COVERED = {
			vehicleIds: [VEHICLE_CAMRY.id, VEHICLE_CIVIC.id],
			otherCurrency: [],
			unavailable: 0
		};

		async function withCoverage(page: Page) {
			await page.route(
				url => url.pathname === '/api/v1/analytics/query',
				route =>
					fulfillData(route, {
						...queryPayload(new URL(route.request().url()).searchParams),
						coverage: COVERED
					})
			);
		}

		const yearStart = (page: Page, year: number) =>
			page.evaluate(y => String(Math.floor(new Date(y, 0, 1).getTime() / 1000)), year);

		test("sums this year so far, and another year's pick asks for that year", async ({ page }) => {
			await openAnalytics(page);
			await withCoverage(page);
			const items = recordRequests(page, '/analytics/query/items');

			const panel = await openTab(page, 'Year in review', 'year-end');

			const year = panel.getByRole('region', { name: `${MOCK_YEAR} in review` });
			await expect(year).toContainText(`${MOCK_YEAR} so far · 2 vehicles`);
			await expect(year).toContainText('$460');
			await expect(year.getByRole('list', { name: `Where it went, ${MOCK_YEAR}` })).toContainText(
				'Maintenance $200'
			);
			const highlights = year.getByRole('list', { name: 'Highlights' });
			await expect(highlights).toContainText('Cheapest car to run');
			await expect(highlights).toContainText('Brake pads · $110.00');
			await expect.poll(() => items.at(-1)?.get('start')).toBe(await yearStart(page, MOCK_YEAR));

			const picker = panel.getByRole('combobox', { name: `${MOCK_YEAR}, report year` });
			await picker.click();
			await page.getByRole('option', { name: String(MOCK_YEAR - 1), exact: true }).click();

			const before = panel.getByRole('region', { name: `${MOCK_YEAR - 1} in review` });
			await expect(before).toBeVisible();
			await expect(before).not.toContainText('so far');
			await expect(
				panel.getByRole('combobox', { name: `${MOCK_YEAR - 1}, report year` })
			).toBeVisible();
			await expect
				.poll(() => items.at(-1)?.get('start'))
				.toBe(await yearStart(page, MOCK_YEAR - 1));
		});

		test('a failed load shows an error, and Retry loads the year', async ({ page }) => {
			await openAnalytics(page);
			await failOnce(page, '/analytics/query/items');
			const panel = await openTab(page, 'Year in review', 'year-end');

			await expect(panel.getByText("Couldn't load year-end summary")).toBeVisible();
			await panel.getByRole('button', { name: 'Retry' }).click();
			await expect(panel.getByRole('region', { name: `${MOCK_YEAR} in review` })).toBeVisible();
			await expect(panel.getByText("Couldn't load year-end summary")).toHaveCount(0);
		});
	});
});
