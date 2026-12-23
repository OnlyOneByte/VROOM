import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';
import { mockChartData } from './support/chart-fixtures';

const POLICY_ID = 'policy-saved-figures';
const TERM_ID = 'term-saved-figures';
const SAVED_START = '2025-02-28T23:00:00.000Z';
const SAVED_END = '2025-09-01T00:00:00.000Z';
const IN_FORCE_DAY = new Date('2025-06-15T00:00:00.000Z');
const STORED_SHARES = [
	{ vehicleId: VEHICLE_CAMRY.id, amount: 720 },
	{ vehicleId: VEHICLE_CIVIC.id, amount: 480 }
];

const TAB_URL = `/vehicles/${VEHICLE_CAMRY.id}?tab=insurance`;
const LIST_URL = '/insurance';
const DETAIL_URL = `/insurance/${POLICY_ID}`;

const SHARE_TEXT = "This car's share $720.00 · $120.00/mo";
const STORED_TOTAL = '$1,200.00';
const LOCAL_MONTHLY = '$200.00';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

const POLICY = {
	id: POLICY_ID,
	company: 'Kiwi Mutual',
	isActive: true,
	vehicleIds: [VEHICLE_CAMRY.id, VEHICLE_CIVIC.id],
	terms: [
		{
			id: TERM_ID,
			policyId: POLICY_ID,
			startDate: SAVED_START,
			endDate: SAVED_END,
			policyNumber: 'KM-6',
			totalCost: 1200,
			monthlyCost: null,
			premiumSplit: { method: 'absolute', allocations: STORED_SHARES },
			premiumShares: STORED_SHARES,
			createdAt: '2025-02-20T00:00:00.000Z',
			updatedAt: '2025-02-20T00:00:00.000Z'
		}
	],
	termVehicleCoverage: [
		{ termId: TERM_ID, vehicleId: VEHICLE_CAMRY.id },
		{ termId: TERM_ID, vehicleId: VEHICLE_CIVIC.id }
	],
	createdAt: '2025-02-20T00:00:00.000Z',
	updatedAt: '2025-02-20T00:00:00.000Z'
};

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, {
		body: await page.screenshot({ fullPage: true }),
		contentType: 'image/png'
	});
}

async function mockPolicyServer(page: Page) {
	await page.route(
		url => url.pathname === '/api/v1/insurance',
		route => (route.request().method() === 'GET' ? fulfillData(route, [POLICY]) : route.fallback())
	);
	await page.route(
		url => url.pathname === `/api/v1/insurance/vehicles/${VEHICLE_CAMRY.id}/policies`,
		route => fulfillData(route, [POLICY])
	);
	await page.route(
		url => url.pathname === `/api/v1/insurance/${POLICY_ID}`,
		route => fulfillData(route, POLICY)
	);
}

async function expectTheme(page: Page, theme: (typeof THEMES)[number]) {
	const root = page.locator('html');
	if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
	else await expect(root).not.toHaveClass(/\bdark\b/);
}

const termFigure = (page: Page, label: string) =>
	page
		.locator('dt', { hasText: new RegExp(`^${label}$`) })
		.locator('xpath=following-sibling::dd[1]');

test.describe('Saved insurance term figures', () => {
	test.use({ serviceWorkers: 'block', timezoneId: 'Pacific/Auckland' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`the tab, list and detail show the stored premium over its local months at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await page.clock.setFixedTime(IN_FORCE_DAY);
				await addSessionCookie(context);
				await mockApi(page);
				await mockChartData(page);
				await mockPolicyServer(page);
				await page.setViewportSize({ width, height: 900 });

				await page.goto(TAB_URL);
				await expectTheme(page, theme);
				const row = page.getByRole('link', { name: /Kiwi Mutual/ });
				await expect(row).toBeVisible();
				await expect(row.getByText(SHARE_TEXT)).toBeVisible();
				await expect(row.getByText(STORED_TOTAL, { exact: true })).toBeVisible();
				await row.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `vehicle-tab-saved-share-${width}-${theme}`);

				await page.goto(LIST_URL);
				await expectTheme(page, theme);
				const card = page.getByRole('link', { name: /Kiwi Mutual/ });
				await expect(card).toBeVisible();
				await expect(card.getByText(`${LOCAL_MONTHLY}/mo`, { exact: true })).toBeVisible();
				await capture(page, testInfo, `insurance-list-saved-monthly-${width}-${theme}`);

				await page.goto(DETAIL_URL);
				await expectTheme(page, theme);
				await expect(page.getByRole('heading', { name: 'Kiwi Mutual' }).first()).toBeVisible();
				await expect(termFigure(page, 'Total cost')).toHaveText(STORED_TOTAL);
				await expect(termFigure(page, 'Monthly')).toHaveText(LOCAL_MONTHLY);
				const shares = page
					.locator('dt', { hasText: 'Premium per vehicle' })
					.locator('xpath=following-sibling::dd[1]');
				await expect(
					shares.getByRole('listitem').filter({ hasText: 'Daily Driver' })
				).toContainText('$720.00');
				await expect(
					shares.getByRole('listitem').filter({ hasText: '2019 Honda Civic' })
				).toContainText('$480.00');
				await termFigure(page, 'Monthly').scrollIntoViewIfNeeded();
				await capture(page, testInfo, `policy-detail-saved-monthly-${width}-${theme}`);
			});
		}
	}
});
