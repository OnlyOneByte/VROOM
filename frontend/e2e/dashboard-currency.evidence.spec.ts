import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { Vehicle } from '#lib/types/index.ts';
import {
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	mockApi,
	vehicleRules
} from './support/mock-api';

const OWN_CAMRY = { ...VEHICLE_CAMRY, ownerCurrency: 'USD' } satisfies Vehicle;

const SHARED_ROADSTER = {
	id: 'vehicle-roadster',
	userId: 'owner-kenji',
	make: 'Mazda',
	model: 'Roadster',
	year: 2021,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	initialMileage: 12000,
	ownerCurrency: 'JPY',
	sharedAccess: { level: 'viewer', sharedBy: 'Kenji', shareId: 's-roadster' },
	rules: vehicleRules('vehicle.read', 'expense.read'),
	createdAt: '2024-01-01T12:00:00.000Z',
	updatedAt: '2024-01-01T12:00:00.000Z'
} satisfies Vehicle;

const SHARED_TRANSIT = {
	...SHARED_ROADSTER,
	id: 'vehicle-transit',
	userId: 'owner-ana',
	make: 'Ford',
	model: 'Transit',
	ownerCurrency: 'USD',
	sharedAccess: { level: 'viewer', sharedBy: 'Ana', shareId: 's-transit' }
} satisfies Vehicle;

const LAST_COVERED_DAY = new Date('2026-06-01T03:00:00.000Z');
const END_DATE_AT_LOCAL_NOON = '2026-06-01T00:00:00.000Z';

const KIWI_POLICY = {
	id: 'policy-kiwi',
	company: 'Kiwi Cover',
	isActive: true,
	notes: null,
	vehicleIds: [OWN_CAMRY.id],
	terms: [
		{
			id: 'term-kiwi',
			policyId: 'policy-kiwi',
			startDate: '2025-06-02T00:00:00.000Z',
			endDate: END_DATE_AT_LOCAL_NOON,
			policyNumber: 'KC-1',
			coverageDescription: 'Full coverage',
			deductibleAmount: 500,
			totalCost: 1200,
			createdAt: '2025-06-02T12:00:00.000Z',
			updatedAt: '2025-06-02T12:00:00.000Z'
		}
	],
	termVehicleCoverage: [{ termId: 'term-kiwi', vehicleId: OWN_CAMRY.id }],
	createdAt: '2025-06-02T12:00:00.000Z',
	updatedAt: '2025-06-02T12:00:00.000Z'
};

function summary(vehicleId: string, amount: number, currency?: string) {
	return {
		...(currency ? { currency } : {}),
		totalAmount: amount,
		expenseCount: 1,
		monthlyAverage: amount,
		recentAmount: amount,
		categoryBreakdown: [{ category: 'fuel', amount, count: 1 }],
		monthlyTrend: [],
		costBuckets: {
			ownershipTotal: 0,
			runningTotal: amount,
			previous: null,
			byVehicle: [{ vehicleId, ownershipTotal: 0, runningTotal: amount, previous: null }]
		}
	};
}

function splitSummary(vehicleId: string, each: number, currency: string) {
	return {
		currency,
		totalAmount: 3 * each,
		expenseCount: 3,
		monthlyAverage: 3 * each,
		recentAmount: 3 * each,
		categoryBreakdown: [
			{ category: 'financial', amount: each, count: 1 },
			{ category: 'fuel', amount: each, count: 1 },
			{ category: 'maintenance', amount: each, count: 1 }
		],
		monthlyTrend: [],
		costBuckets: {
			ownershipTotal: each,
			runningTotal: 2 * each,
			previous: null,
			byVehicle: [{ vehicleId, ownershipTotal: each, runningTotal: 2 * each, previous: null }]
		}
	};
}

const EMPTY_QUERY = {
	metric: 'cost',
	unit: 'USD',
	interval: 'none',
	groupBy: 'vehicle',
	range: { start: 0, end: 0 },
	buckets: [],
	series: [],
	totals: { value: null, perBucket: null, perDistance: null, distance: 0 },
	compare: null
};

type SharedSummaryFor = (period: string) => ReturnType<typeof summary>;

const ROADSTER_IN_YEN: SharedSummaryFor = () => summary(SHARED_ROADSTER.id, 5000);

const TRANSIT_MOVES_TO_EUROS: SharedSummaryFor = period =>
	period === '7d' ? summary(SHARED_TRANSIT.id, 90, 'EUR') : summary(SHARED_TRANSIT.id, 40, 'USD');

const TRANSIT_ALREADY_IN_EUROS: SharedSummaryFor = () => summary(SHARED_TRANSIT.id, 90, 'EUR');

const TRANSIT_IN_DOLLARS: SharedSummaryFor = () => summary(SHARED_TRANSIT.id, 40, 'USD');

const TRANSIT_IN_EUROS_WITHOUT_EXPENSES: SharedSummaryFor = () => ({
	...summary(SHARED_TRANSIT.id, 0, 'EUR'),
	expenseCount: 0,
	categoryBreakdown: [],
	costBuckets: { ownershipTotal: 0, runningTotal: 0, previous: null, byVehicle: [] }
});

const OWNED_IN_DOLLARS = summary(OWN_CAMRY.id, 100);

const OWNED_IN_EUROS = summary(OWN_CAMRY.id, 100, 'EUR');

async function seed(
	page: Page,
	shared: Vehicle,
	sharedSummaryFor: SharedSummaryFor,
	owned: ReturnType<typeof summary> = OWNED_IN_DOLLARS
) {
	await page.clock.setFixedTime(LAST_COVERED_DAY);
	await mockApi(page, { vehicles: [OWN_CAMRY, shared] });
	await page.route('**/api/v1/expenses/summary**', route => {
		const params = new URL(route.request().url()).searchParams;
		if (params.get('vehicleId') !== shared.id) {
			return fulfillData(route, owned);
		}
		return fulfillData(route, sharedSummaryFor(params.get('period') ?? '30d'));
	});
	await page.route('**/api/v1/analytics/query**', route => fulfillData(route, EMPTY_QUERY));
	await page.route('**/api/v1/insurance', route => fulfillData(route, [KIWI_POLICY]));
	await page.route('**/api/v1/transfers', route =>
		fulfillData(route, {
			offers: [],
			photoCopies: [],
			rules: { photosNotCopied: 'keep', copiedOriginals: 'keep', pendingInvites: 'move' }
		})
	);
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

test.use({ timezoneId: 'Pacific/Auckland', locale: 'en-US' });

for (const theme of ['light', 'dark'] as const) {
	for (const width of [375, 1280]) {
		const label = `${theme}-${width}`;

		test.describe(`Shared cars in another currency, ${theme} at ${width}px`, () => {
			test.beforeEach(async ({ page, context }) => {
				await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
			});

			test('the dashboard total leaves out the JPY car and shows it apart in yen', async ({
				page
			}, testInfo) => {
				await seed(page, SHARED_ROADSTER, ROADSTER_IN_YEN);
				await page.goto('/dashboard');
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				const hero = page.getByTestId('dashboard-hero');
				await expect(hero.getByText('$100.00', { exact: true })).toBeVisible();
				await expect(hero).not.toContainText('$5,100.00');
				await expect(page.getByTestId('dashboard-kept-apart')).toHaveText(
					'¥5,000 on cars shared with you, kept in JPY so not in this total'
				);

				const rows = page.getByTestId('vehicle-rows').getByRole('listitem');
				await expect(rows.filter({ hasText: 'Daily Driver' })).toContainText('$100.00');
				await expect(rows.filter({ hasText: '2021 Mazda Roadster' })).toContainText('¥5,000');
				await capture(page, testInfo, `dashboard-kept-apart-${label}`);

				const renewal = page
					.getByTestId('needs-attention')
					.getByRole('listitem')
					.filter({ hasText: 'Kiwi Cover renewal' });
				await expect(renewal).toContainText('Soon');
				await expect(renewal).not.toContainText('Overdue');
				await renewal.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `dashboard-insurance-last-day-${label}`);

				const overflow = await page.evaluate(
					() => document.documentElement.scrollWidth - document.documentElement.clientWidth
				);
				expect(overflow).toBeLessThanOrEqual(0);
			});

			test("a period change labels and totals the shared car by its summary's currency", async ({
				page
			}, testInfo) => {
				await seed(page, SHARED_TRANSIT, TRANSIT_MOVES_TO_EUROS);
				await page.goto('/dashboard');
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				const hero = page.getByTestId('dashboard-hero');
				await expect(hero.getByText('$140.00', { exact: true })).toBeVisible();
				await expect(page.getByTestId('dashboard-kept-apart')).toHaveCount(0);
				const transit = page
					.getByTestId('vehicle-rows')
					.getByRole('listitem')
					.filter({ hasText: '2021 Ford Transit' });
				await expect(transit).toContainText('$40.00');
				await capture(page, testInfo, `dashboard-period-usd-summary-${label}`);

				await page.getByRole('combobox', { name: /^Period:/ }).click();
				await page.getByRole('option', { name: '7 days', exact: true }).click();
				await expect(page).toHaveURL(/\/dashboard\?period=7d$/);

				await expect(hero.getByText('$100.00', { exact: true })).toBeVisible();
				await expect(hero).not.toContainText('$190.00');
				await expect(page.getByTestId('dashboard-kept-apart')).toHaveText(
					'€90.00 on cars shared with you, kept in EUR so not in this total'
				);
				await expect(transit).toContainText('€90.00');
				await expect(transit).not.toContainText('$90.00');
				await capture(page, testInfo, `dashboard-period-eur-summary-kept-apart-${label}`);

				const overflow = await page.evaluate(
					() => document.documentElement.scrollWidth - document.documentElement.clientWidth
				);
				expect(overflow).toBeLessThanOrEqual(0);
			});

			test("on a fresh load the shared car's row reads in its summary's currency, not the vehicle list's", async ({
				page
			}, testInfo) => {
				await seed(page, SHARED_TRANSIT, TRANSIT_ALREADY_IN_EUROS);
				await page.goto('/dashboard');
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				const hero = page.getByTestId('dashboard-hero');
				await expect(hero.getByText('$100.00', { exact: true })).toBeVisible();
				await expect(page.getByTestId('dashboard-kept-apart')).toHaveText(
					'€90.00 on cars shared with you, kept in EUR so not in this total'
				);
				const transit = page
					.getByTestId('vehicle-rows')
					.getByRole('listitem')
					.filter({ hasText: '2021 Ford Transit' });
				await expect(transit).toContainText('€90.00');
				await expect(transit).not.toContainText('$90.00');
				await capture(page, testInfo, `dashboard-fresh-load-eur-summary-row-${label}`);

				const overflow = await page.evaluate(
					() => document.documentElement.scrollWidth - document.documentElement.clientWidth
				);
				expect(overflow).toBeLessThanOrEqual(0);
			});

			test('the owned cars show while a shared summary is still on its way, and the shared row fills in when it arrives', async ({
				page
			}, testInfo) => {
				await seed(page, SHARED_TRANSIT, TRANSIT_IN_DOLLARS);
				let release = () => {};
				const held = new Promise<void>(resolve => (release = resolve));
				await page.route('**/api/v1/expenses/summary**', async route => {
					const params = new URL(route.request().url()).searchParams;
					if (params.get('vehicleId') === SHARED_TRANSIT.id) await held;
					return route.fallback();
				});
				await page.goto('/dashboard');
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				const rows = page.getByTestId('vehicle-rows').getByRole('listitem');
				await expect(rows.filter({ hasText: 'Daily Driver' })).toContainText('$100.00');
				const transit = rows.filter({ hasText: '2021 Ford Transit' });
				await expect(transit.getByTestId('vehicle-spend-pending')).toBeVisible();
				await expect(transit).not.toContainText('$0.00');
				const hero = page.getByTestId('dashboard-hero');
				await expect(hero).not.toHaveAttribute('aria-busy', 'true');
				await expect(hero).not.toContainText('$100.00');
				await capture(page, testInfo, `dashboard-shared-summary-pending-${label}`);

				release();

				await expect(transit).toContainText('$40.00');
				await expect(transit.getByTestId('vehicle-spend-pending')).toHaveCount(0);
				await expect(hero.getByText('$140.00', { exact: true })).toBeVisible();
				await capture(page, testInfo, `dashboard-shared-summary-arrived-${label}`);

				const overflow = await page.evaluate(
					() => document.documentElement.scrollWidth - document.documentElement.clientWidth
				);
				expect(overflow).toBeLessThanOrEqual(0);
			});

			test('after a period change the shared row and the total wait for the shared summary of the new period', async ({
				page
			}, testInfo) => {
				await seed(page, SHARED_TRANSIT, TRANSIT_IN_DOLLARS);
				let release = () => {};
				const held = new Promise<void>(resolve => (release = resolve));
				await page.route('**/api/v1/expenses/summary**', async route => {
					const params = new URL(route.request().url()).searchParams;
					if (params.get('vehicleId') === SHARED_TRANSIT.id && params.get('period') === '7d') {
						await held;
					}
					return route.fallback();
				});
				await page.goto('/dashboard');
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				const hero = page.getByTestId('dashboard-hero');
				await expect(hero.getByText('$140.00', { exact: true })).toBeVisible();
				const transit = page
					.getByTestId('vehicle-rows')
					.getByRole('listitem')
					.filter({ hasText: '2021 Ford Transit' });

				await page.getByRole('combobox', { name: /^Period:/ }).click();
				await page.getByRole('option', { name: '7 days', exact: true }).click();
				await expect(page).toHaveURL(/\/dashboard\?period=7d$/);

				await expect(transit.getByTestId('vehicle-spend-pending')).toBeVisible();
				await expect(transit).not.toContainText('$40.00');
				await expect(hero).not.toContainText('$140.00');
				await expect(hero).toContainText('Loading spending');
				await capture(page, testInfo, `dashboard-shared-summary-period-pending-${label}`);

				release();

				await expect(transit.getByTestId('vehicle-spend-pending')).toHaveCount(0);
				await expect(transit).toContainText('$40.00');
				await expect(hero.getByText('$140.00', { exact: true })).toBeVisible();
				await expect(page.getByRole('combobox', { name: /^Period:/ })).toBeEnabled();
				await capture(page, testInfo, `dashboard-shared-summary-period-arrived-${label}`);
			});

			test('with nothing spent in the period, the split keeps its place when the shared summary arrives', async ({
				page
			}, testInfo) => {
				await seed(page, SHARED_TRANSIT, () => summary(SHARED_TRANSIT.id, 0, 'USD'), {
					...summary(OWN_CAMRY.id, 0),
					currency: 'USD'
				});
				let release = () => {};
				const held = new Promise<void>(resolve => (release = resolve));
				await page.route('**/api/v1/expenses/summary**', async route => {
					const params = new URL(route.request().url()).searchParams;
					if (params.get('vehicleId') === SHARED_TRANSIT.id) await held;
					return route.fallback();
				});
				await page.goto('/dashboard');
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				const hero = page.getByTestId('dashboard-hero');
				const transit = page
					.getByTestId('vehicle-rows')
					.getByRole('listitem')
					.filter({ hasText: '2021 Ford Transit' });
				await expect(transit.getByTestId('vehicle-spend-pending')).toBeVisible();
				await expect(hero.getByTestId('dashboard-hero-skeleton')).toBeVisible();
				const fillUp = page.getByRole('button', { name: 'Log fill-up' }).first();
				const before = await fillUp.boundingBox();
				await capture(page, testInfo, `dashboard-shared-summary-zero-pending-${label}`);

				release();

				await expect(transit.getByTestId('vehicle-spend-pending')).toHaveCount(0);
				await expect(hero.getByTestId('dashboard-split-bar')).toBeAttached();
				await expect(hero.getByTestId('dashboard-hero-skeleton')).toHaveCount(0);
				const after = await fillUp.boundingBox();
				expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThanOrEqual(1);
				await capture(page, testInfo, `dashboard-shared-summary-zero-arrived-${label}`);
			});

			test('with amounts that wrap the legend, the legend, the controls and the first row keep their place when the shared summary arrives', async ({
				page
			}, testInfo) => {
				await seed(
					page,
					SHARED_TRANSIT,
					() => splitSummary(SHARED_TRANSIT.id, 100_000_000, 'IDR'),
					splitSummary(OWN_CAMRY.id, 50_000_000, 'IDR')
				);
				let release = () => {};
				const held = new Promise<void>(resolve => (release = resolve));
				await page.route('**/api/v1/expenses/summary**', async route => {
					const params = new URL(route.request().url()).searchParams;
					if (params.get('vehicleId') === SHARED_TRANSIT.id) await held;
					return route.fallback();
				});
				await page.goto('/dashboard');
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				const hero = page.getByTestId('dashboard-hero');
				const rows = page.getByTestId('vehicle-rows');
				const transit = rows.getByRole('listitem').filter({ hasText: '2021 Ford Transit' });
				await expect(transit.getByTestId('vehicle-spend-pending')).toBeVisible();
				await expect(hero.getByTestId('dashboard-hero-skeleton')).toBeVisible();
				const legend = hero
					.getByRole('list', { includeHidden: true })
					.filter({ hasText: 'Fuel & charging' });
				const entryBoxes = () =>
					legend.getByRole('listitem', { includeHidden: true }).evaluateAll(items =>
						items.map(item => {
							const box = item.getBoundingClientRect();
							return { x: box.x, y: box.y, height: box.height };
						})
					);
				const legendOverflow = () => legend.evaluate(list => list.scrollWidth - list.clientWidth);
				const fillUp = page.getByRole('button', { name: 'Log fill-up' }).first();
				const firstRow = rows.getByRole('listitem').first();
				const controlsBefore = await fillUp.boundingBox();
				const firstRowBefore = await firstRow.boundingBox();
				const entriesBefore = await entryBoxes();
				if (width === 375) expect(await legendOverflow()).toBeLessThanOrEqual(0);
				await capture(page, testInfo, `dashboard-shared-summary-long-legend-pending-${label}`);

				release();

				await expect(transit.getByTestId('vehicle-spend-pending')).toHaveCount(0);
				await expect(hero.getByTestId('dashboard-hero-skeleton')).toHaveCount(0);
				await expect(legend.getByRole('listitem')).toHaveText([
					/Ownership\s*IDR\s*150,000,000/,
					/Fuel & charging\s*IDR\s*150,000,000/,
					/Upkeep\s*IDR\s*150,000,000/
				]);
				expect(await entryBoxes()).toEqual(entriesBefore);
				expect(await fillUp.boundingBox()).toEqual(controlsBefore);
				expect(await firstRow.boundingBox()).toEqual(firstRowBefore);
				if (width === 375) expect(await legendOverflow()).toBeLessThanOrEqual(0);
				await capture(page, testInfo, `dashboard-shared-summary-long-legend-arrived-${label}`);

				const overflow = await page.evaluate(
					() => document.documentElement.scrollWidth - document.documentElement.clientWidth
				);
				expect(overflow).toBeLessThanOrEqual(0);
			});

			test("when the owned summary's currency differs from the cached setting, the hero total and its split read in the summary's", async ({
				page
			}, testInfo) => {
				await seed(page, SHARED_TRANSIT, TRANSIT_IN_DOLLARS, OWNED_IN_EUROS);
				await page.goto('/dashboard');
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				const hero = page.getByTestId('dashboard-hero');
				await expect(hero.getByText('€100.00', { exact: true })).toBeVisible();
				await expect(hero).not.toContainText('$140.00');
				await expect(hero).not.toContainText('€140.00');
				const buckets = hero.getByRole('list').filter({ hasText: 'Fuel & charging' });
				await expect(buckets.getByRole('listitem')).toHaveText([
					/Ownership\s*€0/,
					/Fuel & charging\s*€100/,
					/Upkeep\s*€0/
				]);
				await expect(page.getByTestId('dashboard-kept-apart')).toHaveText(
					'$40.00 on cars shared with you, kept in USD so not in this total'
				);
				const transit = page
					.getByTestId('vehicle-rows')
					.getByRole('listitem')
					.filter({ hasText: '2021 Ford Transit' });
				await expect(transit).toContainText('$40.00');
				await capture(page, testInfo, `dashboard-hero-eur-owned-summary-usd-setting-${label}`);

				const overflow = await page.evaluate(
					() => document.documentElement.scrollWidth - document.documentElement.clientWidth
				);
				expect(overflow).toBeLessThanOrEqual(0);
			});

			test("a shared car with no expenses in the period still reads in its summary's currency", async ({
				page
			}, testInfo) => {
				await seed(page, SHARED_TRANSIT, TRANSIT_IN_EUROS_WITHOUT_EXPENSES);
				await page.goto('/dashboard');
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				await expect(
					page.getByTestId('dashboard-hero').getByText('$100.00', { exact: true })
				).toBeVisible();
				const transit = page
					.getByTestId('vehicle-rows')
					.getByRole('listitem')
					.filter({ hasText: '2021 Ford Transit' });
				await expect(transit).toContainText('€0.00');
				await expect(transit).not.toContainText('$0.00');
				await capture(page, testInfo, `dashboard-empty-eur-summary-row-${label}`);
			});

			test('the Vehicles list formats each car in its own currency', async ({ page }, testInfo) => {
				await seed(page, SHARED_ROADSTER, ROADSTER_IN_YEN);
				await page.goto('/vehicles');
				const rows = page.getByTestId('garage-row');
				await expect(rows.filter({ hasText: 'Daily Driver' })).toContainText('$100');
				await expect(rows.filter({ hasText: '2021 Mazda Roadster' })).toContainText('¥5,000');
				await expect(rows.filter({ hasText: '2021 Mazda Roadster' })).not.toContainText('$');
				await capture(page, testInfo, `vehicles-owner-currency-${label}`);

				const overflow = await page.evaluate(
					() => document.documentElement.scrollWidth - document.documentElement.clientWidth
				);
				expect(overflow).toBeLessThanOrEqual(0);
			});
		});
	}
}
