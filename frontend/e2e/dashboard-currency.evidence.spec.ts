import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { Vehicle } from '#lib/types/index.ts';
import {
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	fulfillVehicles,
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

interface RoadsterOwner {
	currency: string;
	amount: number;
	refreshFails: boolean;
}

const KENJI_IN_YEN = { currency: 'JPY', amount: 5000, refreshFails: false } satisfies RoadsterOwner;

function summary(vehicleId: string, amount: number, currency?: string) {
	return {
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
		},
		...(currency ? { currency } : {})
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

async function seed(page: Page, owner: RoadsterOwner) {
	await page.clock.setFixedTime(LAST_COVERED_DAY);
	await mockApi(page, { vehicles: [OWN_CAMRY, SHARED_ROADSTER] });
	await page.route(
		url => url.pathname === '/api/v1/vehicles',
		route => {
			if (route.request().method() !== 'GET') return route.fallback();
			if (owner.refreshFails) return route.abort();
			return fulfillVehicles(route, [
				OWN_CAMRY,
				{ ...SHARED_ROADSTER, ownerCurrency: owner.currency }
			]);
		}
	);
	await page.route('**/api/v1/expenses/summary**', route => {
		const vehicleId = new URL(route.request().url()).searchParams.get('vehicleId');
		return vehicleId === SHARED_ROADSTER.id
			? fulfillData(route, summary(SHARED_ROADSTER.id, owner.amount, owner.currency))
			: fulfillData(route, summary(OWN_CAMRY.id, 100));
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

async function expectNoOverflow(page: Page) {
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	);
	expect(overflow).toBeLessThanOrEqual(0);
}

async function switchToSevenDays(page: Page) {
	await page.getByRole('combobox', { name: 'Period: 30 days' }).click();
	await page.getByRole('option', { name: '7 days' }).click();
	await expect(page.getByRole('combobox', { name: 'Period: 7 days' })).toBeVisible();
}

async function expectRoadsterInEuros(page: Page) {
	const hero = page.getByTestId('dashboard-hero');
	await expect(hero.getByText('$100.00', { exact: true })).toBeVisible();
	await expect(hero).not.toContainText('$140.00');
	await expect(page.getByTestId('dashboard-kept-apart')).toHaveText(
		'€40.00 on cars shared with you, kept in EUR so not in this total'
	);
	const roadster = page
		.getByTestId('vehicle-rows')
		.getByRole('listitem')
		.filter({ hasText: '2021 Mazda Roadster' });
	await expect(roadster).toContainText('€40.00');
	await expect(roadster).not.toContainText('¥');
}

test.use({ timezoneId: 'Pacific/Auckland', locale: 'en-US' });

for (const theme of ['light', 'dark'] as const) {
	for (const width of [375, 1280]) {
		const label = `${theme}-${width}`;

		test.describe(`Shared cars in another currency, ${theme} at ${width}px`, () => {
			let owner: RoadsterOwner;

			test.beforeEach(async ({ page, context }) => {
				owner = { ...KENJI_IN_YEN };
				await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await seed(page, owner);
			});

			test('the dashboard total leaves out the JPY car and shows it apart in yen', async ({
				page
			}, testInfo) => {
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

			test('after the owner moves to euros, a period change labels and keeps apart the car in EUR', async ({
				page
			}, testInfo) => {
				await page.goto('/dashboard');
				await expect(page.getByTestId('dashboard-kept-apart')).toContainText('¥5,000');
				await capture(page, testInfo, `dashboard-owner-currency-before-${label}`);

				Object.assign(owner, { currency: 'EUR', amount: 40 });
				const refresh = page.waitForRequest(
					request =>
						new URL(request.url()).pathname === '/api/v1/vehicles' && request.method() === 'GET'
				);
				await switchToSevenDays(page);
				await refresh;
				await expectRoadsterInEuros(page);
				await capture(page, testInfo, `dashboard-owner-currency-after-${label}`);
				await expectNoOverflow(page);
			});

			test('when the vehicle list refresh fails, the card still shows the summary in EUR', async ({
				page
			}, testInfo) => {
				await page.goto('/dashboard');
				await expect(page.getByTestId('dashboard-kept-apart')).toContainText('¥5,000');

				Object.assign(owner, { currency: 'EUR', amount: 40, refreshFails: true });
				const refresh = page.waitForEvent(
					'requestfailed',
					request => new URL(request.url()).pathname === '/api/v1/vehicles'
				);
				await switchToSevenDays(page);
				await refresh;
				await expectRoadsterInEuros(page);
				await capture(page, testInfo, `dashboard-owner-currency-refresh-failed-${label}`);
				await expectNoOverflow(page);
			});

			test('the Vehicles list formats each car in its own currency', async ({ page }, testInfo) => {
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
