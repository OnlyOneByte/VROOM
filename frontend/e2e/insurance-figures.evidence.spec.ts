import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
	POLICY_EXPIRED,
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';

const TODAY_IN_AUCKLAND = new Date('2026-03-10T00:00:00.000Z');
const MAR_1_AT_AUCKLAND_NOON = '2026-02-28T23:00:00.000Z';
const APR_1_AT_AUCKLAND_NOON = '2026-03-31T23:00:00.000Z';

const SPLIT_POLICY = {
	...POLICY_EXPIRED,
	id: 'policy-pacific',
	company: 'Pacific Mutual',
	notes: null,
	vehicleIds: [VEHICLE_CAMRY.id, VEHICLE_CIVIC.id],
	terms: [
		{
			id: 'term-pacific',
			policyId: 'policy-pacific',
			startDate: MAR_1_AT_AUCKLAND_NOON,
			endDate: APR_1_AT_AUCKLAND_NOON,
			policyNumber: 'PM-13',
			totalCost: 480,
			premiumShares: [
				{ vehicleId: VEHICLE_CAMRY.id, amount: 240 },
				{ vehicleId: VEHICLE_CIVIC.id, amount: 240 }
			],
			createdAt: MAR_1_AT_AUCKLAND_NOON,
			updatedAt: MAR_1_AT_AUCKLAND_NOON
		}
	],
	termVehicleCoverage: [
		{ termId: 'term-pacific', vehicleId: VEHICLE_CAMRY.id },
		{ termId: 'term-pacific', vehicleId: VEHICLE_CIVIC.id }
	]
};

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function expectNoHorizontalOverflow(page: Page) {
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	);
	expect(overflow).toBeLessThanOrEqual(0);
}

async function pickDate(page: Page, label: string, typed: string) {
	await page.getByLabel(label).click();
	const popup = page.getByRole('dialog');
	const input = popup.getByLabel('Type a date');
	await input.fill(typed);
	await input.press('Enter');
	await expect(popup).toBeHidden();
}

test.use({ timezoneId: 'Pacific/Auckland', locale: 'en-US', serviceWorkers: 'block' });

for (const theme of ['light', 'dark'] as const) {
	for (const width of [375, 1280]) {
		const label = `${theme}-${width}`;

		test.describe(`Insurance figures in Pacific/Auckland, ${theme} at ${width}px`, () => {
			test.beforeEach(async ({ page, context }) => {
				await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await page.clock.setFixedTime(TODAY_IN_AUCKLAND);
				await mockApi(page);
			});

			test("a saved Mar 1 to Apr 1 term shows this car's share over one month", async ({
				page
			}, testInfo) => {
				await page.route(
					url => url.pathname === `/api/v1/insurance/vehicles/${VEHICLE_CAMRY.id}/policies`,
					route => fulfillData(route, [SPLIT_POLICY])
				);
				await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=insurance`);
				const html = page.locator('html');
				if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
				else await expect(html).not.toHaveClass(/\bdark\b/);

				const row = page.getByRole('link', { name: /^Pacific Mutual/ });
				await expect(row).toContainText('Mar 1, 2026 – Apr 1, 2026');
				await expect(row).toContainText('$480');
				await expect(row).toContainText("This car's share $240.00 · $240.00/mo");
				await expect(row).not.toContainText('$120.00/mo');
				await capture(page, testInfo, `tab-share-one-month-${label}`);
				await expectNoHorizontalOverflow(page);
			});

			test('a 100 per month term from Jan 15 to Jul 15, 2025 splits a 600 premium on the form', async ({
				page
			}, testInfo) => {
				const posts: Array<Record<string, unknown>> = [];
				await page.route(
					url => url.pathname === '/api/v1/insurance',
					route => {
						if (route.request().method() !== 'POST') return route.fallback();
						posts.push((route.request().postDataJSON() ?? {}) as Record<string, unknown>);
						return fulfillData(route, SPLIT_POLICY, 201);
					}
				);
				await page.goto('/insurance/new');
				await page.getByLabel('Insurance company *').fill('Pacific Mutual');
				await pickDate(page, 'Start date *', '1/15/2025');
				await expect(page.getByLabel('Start date *')).toHaveText(/Jan 15, 2025/);
				await pickDate(page, 'End date *', '7/15/2025');
				await expect(page.getByLabel('End date *')).toHaveText(/Jul 15, 2025/);
				await page.getByRole('checkbox', { name: 'Daily Driver' }).click();
				await page.getByRole('checkbox', { name: '2019 Honda Civic' }).click();
				await page.locator('#monthly-cost').fill('100');

				await page.getByRole('button', { name: 'Fixed $' }).click();
				await page.getByRole('spinbutton', { name: 'Amount for Daily Driver' }).fill('400');
				const remaining = page.getByTestId('split-remaining');
				await expect(remaining).toContainText('Remaining $200.00');
				await remaining.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `form-split-600-remaining-${label}`);

				await page.getByRole('spinbutton', { name: 'Amount for 2019 Honda Civic' }).fill('200');
				await expect(remaining).toContainText('Remaining $0.00');
				await capture(page, testInfo, `form-split-600-balanced-${label}`);
				await expectNoHorizontalOverflow(page);

				await page.getByRole('button', { name: /Create policy/ }).click();
				await expect.poll(() => posts.length).toBe(1);
				expect(posts[0]).toHaveProperty('timeZone', 'Pacific/Auckland');
				const [term] = posts[0]?.['terms'] as Array<Record<string, unknown>>;
				expect(term).toMatchObject({
					monthlyCost: 100,
					splitConfig: {
						method: 'absolute',
						allocations: [
							{ vehicleId: VEHICLE_CAMRY.id, amount: 400 },
							{ vehicleId: VEHICLE_CIVIC.id, amount: 200 }
						]
					}
				});
			});
		});
	}
}
