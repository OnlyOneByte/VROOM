import { test, expect, type Page, type TestInfo } from '@playwright/test';
import {
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';

const POLICY_ID = 'policy-nz';
const TERM_ID = 'term-nz';

const AUCKLAND_TERM = {
	id: TERM_ID,
	policyId: POLICY_ID,
	startDate: '2025-01-14T23:00:00.000Z',
	endDate: '2025-07-15T00:00:00.000Z',
	policyNumber: 'NZ-2025',
	monthlyCost: 100,
	premiumSplit: {
		method: 'absolute',
		allocations: [
			{ vehicleId: VEHICLE_CAMRY.id, amount: 300 },
			{ vehicleId: VEHICLE_CIVIC.id, amount: 300 }
		]
	},
	premiumShares: [
		{ vehicleId: VEHICLE_CAMRY.id, amount: 300 },
		{ vehicleId: VEHICLE_CIVIC.id, amount: 300 }
	],
	createdAt: '2025-01-10T00:00:00.000Z',
	updatedAt: '2025-01-10T00:00:00.000Z'
};

const AUCKLAND_POLICY = {
	id: POLICY_ID,
	company: 'Harbour Mutual',
	isActive: true,
	vehicleIds: [VEHICLE_CAMRY.id, VEHICLE_CIVIC.id],
	terms: [AUCKLAND_TERM],
	termVehicleCoverage: [
		{ termId: TERM_ID, vehicleId: VEHICLE_CAMRY.id },
		{ termId: TERM_ID, vehicleId: VEHICLE_CIVIC.id }
	],
	createdAt: '2025-01-10T00:00:00.000Z',
	updatedAt: '2025-01-10T00:00:00.000Z'
};

const VIEWPORTS = [
	{ name: 'mobile', width: 375, height: 812 },
	{ name: 'desktop', width: 1280, height: 900 }
];
const THEMES = ['light', 'dark'] as const;

async function mockAucklandPolicy(page: Page) {
	await mockApi(page);
	await page.route(
		url => url.pathname === `/api/v1/insurance/vehicles/${VEHICLE_CAMRY.id}/policies`,
		route => fulfillData(route, [AUCKLAND_POLICY])
	);
	await page.route(
		url => url.pathname === `/api/v1/insurance/${POLICY_ID}`,
		route => fulfillData(route, AUCKLAND_POLICY)
	);
	await page.route(
		url => url.pathname === `/api/v1/insurance/${POLICY_ID}/claims`,
		route => fulfillData(route, [])
	);
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

test.describe('Insurance billed months in a UTC+13 zone', () => {
	test.use({ timezoneId: 'Pacific/Auckland' });

	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			test.describe(`${viewport.name} ${viewport.width}px, ${theme}`, () => {
				test.use({ viewport: { width: viewport.width, height: viewport.height } });

				test.beforeEach(async ({ context }) => {
					await addSessionCookie(context);
					await context.addInitScript(
						mode => localStorage.setItem('vroom-theme-preference', mode),
						theme
					);
				});

				test('the insurance tab bills a Jan 15 to Jul 15 term for six months', async ({
					page
				}, testInfo) => {
					await mockAucklandPolicy(page);
					await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=insurance`);

					const row = page.getByRole('link', { name: /^Harbour Mutual/ });
					await expect(row).toContainText("This car's share $300.00 · $50.00/mo");
					await expect(row).toContainText('$600.00');
					await expect(row).not.toContainText('$700.00');
					await row.scrollIntoViewIfNeeded();
					await capture(page, testInfo, `insurance-tab-${viewport.name}-${theme}`);
				});

				test('the term form splits the same six-month premium and accepts 300 + 300', async ({
					page
				}, testInfo) => {
					await mockAucklandPolicy(page);
					await page.goto(`/insurance/${POLICY_ID}/terms/${TERM_ID}/edit`);

					await expect(page.locator('#monthly-cost')).toHaveValue('100');
					const split = page.locator('#premium-split');
					await expect(split).toContainText('$600.00 / $600.00');
					await expect(split.getByTestId('split-remaining')).toContainText('$0.00');
					await expect(split).not.toContainText('$700.00');
					await split.scrollIntoViewIfNeeded();
					await capture(page, testInfo, `term-form-total-${viewport.name}-${theme}`);
				});
			});
		}
	}
});

const AUCKLAND_MORNING = '2026-06-16T08:00:00+12:00';
const LAST_NIGHT_SIGN_IN = Math.floor(Date.parse('2026-06-15T23:30:00+12:00') / 1000);

async function mockLateSignIn(page: Page) {
	await mockApi(page);
	await page.route(
		url => url.pathname === '/api/v1/auth/sessions',
		route =>
			fulfillData(route, [
				{
					id: 'this-browser-handle-0000',
					current: true,
					createdAt: LAST_NIGHT_SIGN_IN,
					lastSeenAt: LAST_NIGHT_SIGN_IN,
					device: 'Chrome on Linux',
					network: '198.51.100.0/24',
					signInMethod: 'google',
					installedApp: false
				}
			])
	);
}

test.describe('Relative day labels count local calendar days', () => {
	test.use({ timezoneId: 'Pacific/Auckland' });

	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			test.describe(`${viewport.name} ${viewport.width}px, ${theme}`, () => {
				test.use({ viewport: { width: viewport.width, height: viewport.height } });

				test.beforeEach(async ({ context }) => {
					await addSessionCookie(context);
					await context.addInitScript(
						mode => localStorage.setItem('vroom-theme-preference', mode),
						theme
					);
				});

				test('at 08:00 a sign-in from 23:30 last night reads as yesterday', async ({
					page
				}, testInfo) => {
					await page.clock.setFixedTime(new Date(AUCKLAND_MORNING));
					await mockLateSignIn(page);
					await page.goto('/settings/account');

					const item = page.getByRole('list', { name: 'Sessions' }).getByRole('listitem');
					await expect(item).toContainText('Signed in yesterday with Google');
					await expect(item).not.toContainText('Signed in today');
					await item.scrollIntoViewIfNeeded();
					await capture(page, testInfo, `sessions-signed-in-yesterday-${viewport.name}-${theme}`);
				});
			});
		}
	}
});
