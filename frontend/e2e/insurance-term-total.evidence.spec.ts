import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';

const POLICY_ID = 'policy-term-total';
const TERM_ID = 'term-legacy';
const NEW_URL = `/insurance/${POLICY_ID}/terms/new`;
const EDIT_URL = `/insurance/${POLICY_ID}/terms/${TERM_ID}/edit`;
const SAVED_START = '2026-03-14T23:00:00.000Z';
const SAVED_END = '2026-04-15T00:00:00.000Z';
const STORED_SHARES = [
	{ vehicleId: VEHICLE_CAMRY.id, amount: 120 },
	{ vehicleId: VEHICLE_CIVIC.id, amount: 80 }
];

const MONTHLY_PREMIUM_COPY = 'The premium is the monthly cost for each billed month of the term.';
const KEPT_PREMIUM_COPY =
	'This term keeps its saved premium of $200.00. Change the dates or costs to recalculate it.';

const SAVED_PREMIUM_LABEL = 'Premium (saved)';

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
			policyNumber: 'KM-1',
			totalCost: null,
			monthlyCost: 100,
			premiumSplit: { method: 'absolute', allocations: STORED_SHARES },
			premiumShares: STORED_SHARES,
			createdAt: '2026-03-01T00:00:00.000Z',
			updatedAt: '2026-03-01T00:00:00.000Z'
		}
	],
	termVehicleCoverage: [
		{ termId: TERM_ID, vehicleId: VEHICLE_CAMRY.id },
		{ termId: TERM_ID, vehicleId: VEHICLE_CIVIC.id }
	],
	createdAt: '2026-03-01T00:00:00.000Z',
	updatedAt: '2026-03-01T00:00:00.000Z'
};

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, {
		body: await page.screenshot({ fullPage: true }),
		contentType: 'image/png'
	});
}

async function mockPolicyServer(page: Page) {
	const puts: Array<Record<string, unknown>> = [];
	const posts: Array<Record<string, unknown>> = [];
	await page.route(
		url => url.pathname === `/api/v1/insurance/${POLICY_ID}`,
		route => fulfillData(route, POLICY)
	);
	await page.route(
		url => url.pathname === `/api/v1/insurance/${POLICY_ID}/terms/${TERM_ID}`,
		route => {
			if (route.request().method() !== 'PUT') return route.fallback();
			puts.push((route.request().postDataJSON() ?? {}) as Record<string, unknown>);
			return fulfillData(route, POLICY);
		}
	);
	await page.route(
		url => url.pathname === `/api/v1/insurance/${POLICY_ID}/terms`,
		route => {
			if (route.request().method() !== 'POST') return route.fallback();
			posts.push((route.request().postDataJSON() ?? {}) as Record<string, unknown>);
			return fulfillData(route, POLICY, 201);
		}
	);
	return { puts, posts };
}

async function pickDate(page: Page, label: string, typed: string) {
	await page.getByLabel(label).click();
	const popup = page.getByRole('dialog');
	const input = popup.getByLabel('Type a date');
	await input.fill(typed);
	await input.press('Enter');
	await expect(popup).toBeHidden();
}

const splitSection = (page: Page) => page.locator('#premium-split');

test.describe('Insurance term form premium total', () => {
	test.use({ serviceWorkers: 'block', timezoneId: 'Pacific/Auckland' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`a new monthly term and an unchanged edit show the premium the API charges at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await mockApi(page);
				const server = await mockPolicyServer(page);
				await page.setViewportSize({ width, height: 900 });

				await page.goto(NEW_URL);
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);
				await expect(page.getByRole('heading', { name: 'Add term' })).toBeVisible();

				await pickDate(page, 'Start date *', '1/15/2025');
				await pickDate(page, 'End date *', '7/15/2025');
				await page.locator('#monthly-cost').fill('100');
				await page.getByRole('checkbox', { name: 'Daily Driver' }).click();
				await page.getByRole('checkbox', { name: '2019 Honda Civic' }).click();
				await expect(page.getByRole('heading', { name: 'Premium per vehicle' })).toBeVisible();
				await expect(splitSection(page)).toContainText('$600.00');
				await expect(splitSection(page)).toContainText('$300.00');
				await expect(splitSection(page)).toContainText(MONTHLY_PREMIUM_COPY);
				await expect(page.getByTestId('kept-premium-note')).toHaveCount(0);
				await expect(splitSection(page).getByText(SAVED_PREMIUM_LABEL)).toHaveCount(0);
				await splitSection(page).scrollIntoViewIfNeeded();
				await capture(page, testInfo, `new-term-total-${width}-${theme}`);

				await page.getByRole('button', { name: 'Save term' }).click();
				await expect.poll(() => server.posts.length).toBe(1);
				expect(server.posts[0]).toMatchObject({
					monthlyCost: 100,
					timeZone: 'Pacific/Auckland',
					splitConfig: { method: 'even' }
				});
				await expect(page).toHaveURL(/\/insurance$/);

				await page.goto(EDIT_URL);
				await expect(page.getByRole('heading', { name: 'Edit term' })).toBeVisible();
				await expect(page.locator('#policy-number')).toHaveValue('KM-1');
				await expect(splitSection(page)).toContainText('$200.00 / $200.00');
				await expect(page.getByTestId('kept-premium-note')).toHaveText(KEPT_PREMIUM_COPY);
				await expect(splitSection(page)).not.toContainText(MONTHLY_PREMIUM_COPY);
				await expect(splitSection(page).getByText(SAVED_PREMIUM_LABEL)).toBeVisible();
				await expect(page.getByRole('spinbutton', { name: 'Amount for Daily Driver' })).toHaveValue(
					'120'
				);
				await expect(
					page.getByRole('spinbutton', { name: 'Amount for 2019 Honda Civic' })
				).toHaveValue('80');
				await page.locator('#policy-number').fill('KM-2');
				await expect(page.getByText('Split amounts must total the premium')).toHaveCount(0);
				await splitSection(page).scrollIntoViewIfNeeded();
				await capture(page, testInfo, `unchanged-edit-total-${width}-${theme}`);

				await page.getByRole('button', { name: 'Update term' }).click();
				await expect.poll(() => server.puts.length).toBe(1);
				expect(server.puts[0]).toStrictEqual({
					policyNumber: 'KM-2',
					timeZone: 'Pacific/Auckland'
				});
				await expect(page.getByText('Split amounts must total the premium')).toHaveCount(0);
				await expect(page).toHaveURL(/\/insurance$/);
			});
		}
	}
});
