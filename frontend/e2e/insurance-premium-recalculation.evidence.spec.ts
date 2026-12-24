import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';

const POLICY_ID = 'policy-recalculation';
const TERM_ID = 'term-inflated';
const ZONE = 'Pacific/Kiritimati';
const TERM_PATH = `/api/v1/insurance/${POLICY_ID}/terms/${TERM_ID}`;
const NOTICE =
	"This premium is higher than VROOM calculates from the term's dates and rate (stored $700.00, calculated $600.00). Premiums saved from UTC+13 or UTC+14 before the first VROOM release after 0.2.0 could be one month too high. If yours is, edit the term and enter $600.00. Saving a new premium replaces this term's premium expenses, including their receipts and payer assignments.";

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

const POLICY = {
	id: POLICY_ID,
	company: 'Line Islands Mutual',
	isActive: true,
	vehicleIds: [VEHICLE_CAMRY.id, VEHICLE_CIVIC.id],
	terms: [
		{
			id: TERM_ID,
			policyId: POLICY_ID,
			startDate: '2026-09-30T22:00:00.000Z',
			endDate: '2027-03-31T22:00:00.000Z',
			policyNumber: 'LIM-7',
			totalCost: null,
			monthlyCost: 100,
			premiumSplit: { method: 'even', vehicleIds: [VEHICLE_CAMRY.id, VEHICLE_CIVIC.id] },
			premiumShares: [
				{ vehicleId: VEHICLE_CAMRY.id, amount: 350 },
				{ vehicleId: VEHICLE_CIVIC.id, amount: 350 }
			],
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
	const checks: string[] = [];
	const edits: Array<Record<string, unknown>> = [];
	await page.route(
		url => url.pathname === `/api/v1/insurance/${POLICY_ID}`,
		route => fulfillData(route, POLICY)
	);
	await page.route(
		url => url.pathname === `${TERM_PATH}/premium-check`,
		route => {
			checks.push(new URL(route.request().url()).searchParams.get('timeZone') ?? '');
			return fulfillData(route, { stored: 700, recalculated: 600, offer: true });
		}
	);
	await page.route(
		url => url.pathname === TERM_PATH,
		route => {
			if (route.request().method() !== 'PUT') return route.fallback();
			edits.push((route.request().postDataJSON() ?? {}) as Record<string, unknown>);
			return fulfillData(route, POLICY);
		}
	);
	return { checks, edits };
}

test.describe('Insurance premium check', () => {
	test.use({ serviceWorkers: 'block', timezoneId: ZONE });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`a premium above the calculated one shows the notice and opens the term edit form at ${width}px in ${theme}`, async ({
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

				await page.goto(`/insurance/${POLICY_ID}`);
				const notice = page.getByTestId('premium-check');
				await expect(notice).toBeVisible();
				await expect(notice).toContainText(NOTICE);
				expect(server.checks).toContain(ZONE);
				await notice.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `premium-check-notice-${width}-${theme}`);

				await notice.getByRole('button', { name: 'Edit term' }).click();
				await expect(page).toHaveURL(url => url.pathname.endsWith(`/terms/${TERM_ID}/edit`));
				const editUrl = new URL(page.url());
				expect(editUrl.searchParams.get('review')).toBeNull();
				expect(editUrl.searchParams.get('returnTo')).toBe(`/insurance/${POLICY_ID}`);
				await expect(page.getByRole('button', { name: /Update term/ })).toBeVisible();
				await expect(page.getByTestId('premium-check')).toHaveCount(0);
				await capture(page, testInfo, `premium-check-edit-form-${width}-${theme}`);
				expect(server.edits).toHaveLength(0);
			});
		}
	}
});
