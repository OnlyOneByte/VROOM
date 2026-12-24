import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';
import { mockChartData } from './support/chart-fixtures';

const SAVED_START = '2025-02-28T23:00:00.000Z';
const SAVED_END = '2025-09-01T00:00:00.000Z';
const IN_FORCE_DAY = new Date('2025-06-15T00:00:00.000Z');
const COVERED = [VEHICLE_CAMRY.id, VEHICLE_CIVIC.id];

const TAB_URL = `/vehicles/${VEHICLE_CAMRY.id}?tab=insurance`;
const LIST_URL = '/insurance';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

interface SavedTermCase {
	slug: string;
	company: string;
	totalCost: number | null;
	monthlyCost: number | null;
	premiumSplit: unknown;
	shares: { vehicleId: string; amount: number }[];
	covered?: string[];
	tabShare: string;
	tabCost: string;
	list: string;
	detail: { total: string; monthly: string; heading: string; shares: [string, string][] };
}

const CASES: SavedTermCase[] = [
	{
		slug: 'saved-total',
		company: 'Kiwi Mutual',
		totalCost: 1200,
		monthlyCost: null,
		premiumSplit: {
			method: 'absolute',
			allocations: [
				{ vehicleId: VEHICLE_CAMRY.id, amount: 720 },
				{ vehicleId: VEHICLE_CIVIC.id, amount: 480 }
			]
		},
		shares: [
			{ vehicleId: VEHICLE_CAMRY.id, amount: 720 },
			{ vehicleId: VEHICLE_CIVIC.id, amount: 480 }
		],
		tabShare: "This car's share $720.00 · $120.00/mo",
		tabCost: '$1,200.00',
		list: '$1,200.00 per term · $200.00/mo',
		detail: {
			total: '$1,200.00',
			monthly: '$200.00',
			heading: 'Premium per vehicle · custom split',
			shares: [
				['Daily Driver', '$720.00'],
				['2019 Honda Civic', '$480.00']
			]
		}
	},
	{
		slug: 'monthly-only',
		company: 'Tui Assurance',
		totalCost: null,
		monthlyCost: 100,
		premiumSplit: { method: 'even', vehicleIds: COVERED },
		shares: [
			{ vehicleId: VEHICLE_CAMRY.id, amount: 420 },
			{ vehicleId: VEHICLE_CIVIC.id, amount: 280 }
		],
		tabShare: 'Booked so far for this car $420.00 · $70.00/mo',
		tabCost: '$600.00',
		list: '$100.00/mo',
		detail: {
			total: '$600.00',
			monthly: '$100.00',
			heading: 'Booked so far · split evenly',
			shares: [
				['Daily Driver', '$420.00'],
				['2019 Honda Civic', '$280.00']
			]
		}
	},
	{
		slug: 'monthly-only-partial',
		company: 'Kea Cover',
		totalCost: null,
		monthlyCost: 100,
		premiumSplit: { method: 'even', vehicleIds: COVERED },
		shares: [
			{ vehicleId: VEHICLE_CAMRY.id, amount: 200 },
			{ vehicleId: VEHICLE_CIVIC.id, amount: 200 }
		],
		tabShare: 'Booked so far for this car $200.00 · $33.33/mo',
		tabCost: '$600.00',
		list: '$100.00/mo',
		detail: {
			total: '$600.00',
			monthly: '$100.00',
			heading: 'Booked so far · split evenly',
			shares: [
				['Daily Driver', '$200.00'],
				['2019 Honda Civic', '$200.00']
			]
		}
	},
	{
		slug: 'partial-split',
		company: 'Harbour Insure',
		totalCost: 1200,
		monthlyCost: null,
		premiumSplit: { method: 'even', vehicleIds: COVERED },
		shares: [
			{ vehicleId: VEHICLE_CAMRY.id, amount: 400 },
			{ vehicleId: VEHICLE_CIVIC.id, amount: 400 }
		],
		tabShare: "This car's share $400.00 · $66.67/mo · Not assigned to a vehicle: $400.00",
		tabCost: '$1,200.00',
		list: '$1,200.00 per term · $200.00/mo',
		detail: {
			total: '$1,200.00',
			monthly: '$200.00',
			heading: 'Premium per vehicle · split evenly',
			shares: [
				['Daily Driver', '$400.00'],
				['2019 Honda Civic', '$400.00'],
				['Not assigned to a vehicle', '$400.00']
			]
		}
	},
	{
		slug: 'single-survivor',
		company: 'Pohutukawa General',
		totalCost: 1200,
		monthlyCost: null,
		premiumSplit: null,
		shares: [{ vehicleId: VEHICLE_CAMRY.id, amount: 600 }],
		covered: [VEHICLE_CAMRY.id],
		tabShare: "This car's share $600.00 · $100.00/mo · Not assigned to a vehicle: $600.00",
		tabCost: '$1,200.00',
		list: '$1,200.00 per term · $200.00/mo',
		detail: {
			total: '$1,200.00',
			monthly: '$200.00',
			heading: 'Premium per vehicle · split evenly',
			shares: [
				['Daily Driver', '$600.00'],
				['Not assigned to a vehicle', '$600.00']
			]
		}
	}
];

function policyOf(c: SavedTermCase) {
	const policyId = `policy-${c.slug}`;
	const termId = `term-${c.slug}`;
	const covered = c.covered ?? COVERED;
	return {
		id: policyId,
		company: c.company,
		isActive: true,
		vehicleIds: covered,
		terms: [
			{
				id: termId,
				policyId,
				startDate: SAVED_START,
				endDate: SAVED_END,
				totalCost: c.totalCost,
				monthlyCost: c.monthlyCost,
				premiumSplit: c.premiumSplit,
				premiumShares: c.shares,
				createdAt: '2025-02-20T00:00:00.000Z',
				updatedAt: '2025-02-20T00:00:00.000Z'
			}
		],
		termVehicleCoverage: covered.map(vehicleId => ({ termId, vehicleId })),
		createdAt: '2025-02-20T00:00:00.000Z',
		updatedAt: '2025-02-20T00:00:00.000Z'
	};
}

const POLICIES = CASES.map(policyOf);

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, {
		body: await page.screenshot({ fullPage: true }),
		contentType: 'image/png'
	});
}

async function mockPolicyServer(page: Page) {
	await page.route(
		url => url.pathname === '/api/v1/insurance',
		route => (route.request().method() === 'GET' ? fulfillData(route, POLICIES) : route.fallback())
	);
	await page.route(
		url => url.pathname === `/api/v1/insurance/vehicles/${VEHICLE_CAMRY.id}/policies`,
		route => fulfillData(route, POLICIES)
	);
	for (const policy of POLICIES) {
		await page.route(
			url => url.pathname === `/api/v1/insurance/${policy.id}`,
			route => fulfillData(route, policy)
		);
	}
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
			test(`the tab, list and detail show saved, monthly-only and partial-split premiums over local months at ${width}px in ${theme}`, async ({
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
				for (const c of CASES) {
					const row = page.getByRole('link', { name: new RegExp(c.company) });
					await expect(row).toBeVisible();
					await expect(row.getByText(c.tabShare, { exact: true })).toBeVisible();
					await expect(row.getByText(c.tabCost, { exact: true })).toBeVisible();
					await row.scrollIntoViewIfNeeded();
					await capture(page, testInfo, `vehicle-tab-${c.slug}-${width}-${theme}`);
				}

				await page.goto(LIST_URL);
				await expectTheme(page, theme);
				for (const c of CASES) {
					const card = page.getByRole('link', { name: new RegExp(c.company) });
					await expect(card).toBeVisible();
					await expect(card.locator('p', { hasText: '/mo' })).toHaveText(c.list);
				}
				await capture(page, testInfo, `insurance-list-saved-figures-${width}-${theme}`);

				for (const c of CASES) {
					await page.goto(`/insurance/policy-${c.slug}`);
					await expectTheme(page, theme);
					await expect(page.getByRole('heading', { name: c.company }).first()).toBeVisible();
					await expect(termFigure(page, 'Total cost')).toHaveText(c.detail.total);
					await expect(termFigure(page, 'Monthly')).toHaveText(c.detail.monthly);
					const shares = page
						.locator('dt', { hasText: c.detail.heading })
						.locator('xpath=following-sibling::dd[1]');
					await expect(shares.getByRole('listitem')).toHaveCount(c.detail.shares.length);
					for (const [name, amount] of c.detail.shares) {
						await expect(shares.getByRole('listitem').filter({ hasText: name })).toContainText(
							amount
						);
					}
					await termFigure(page, 'Monthly').scrollIntoViewIfNeeded();
					await capture(page, testInfo, `policy-detail-${c.slug}-${width}-${theme}`);
				}
			});
		}
	}
});
