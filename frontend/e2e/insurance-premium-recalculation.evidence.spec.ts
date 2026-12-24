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
const CONFIRM_PATH = `/api/v1/insurance/${POLICY_ID}/terms/${TERM_ID}/premium-recalculation`;
const STORED_SHARES = [
	{ vehicleId: VEHICLE_CAMRY.id, amount: 350 },
	{ vehicleId: VEHICLE_CIVIC.id, amount: 350 }
];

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
			premiumSplit: null,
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

const OFFER = {
	termId: TERM_ID,
	revision: 'revision-1',
	storedPremium: 700,
	recalculatedPremium: 600,
	shares: STORED_SHARES.map(share => ({
		vehicleId: share.vehicleId,
		storedPremium: 350,
		recalculatedPremium: 300
	}))
};

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, {
		body: await page.screenshot({ fullPage: true }),
		contentType: 'image/png'
	});
}

async function mockPolicyServer(page: Page) {
	const confirms: Array<Record<string, unknown>> = [];
	const previews: string[] = [];
	await page.route(
		url => url.pathname === `/api/v1/insurance/${POLICY_ID}`,
		route => fulfillData(route, POLICY)
	);
	await page.route(
		url => url.pathname === `/api/v1/insurance/${POLICY_ID}/premium-recalculations`,
		route => {
			previews.push(new URL(route.request().url()).searchParams.get('timeZone') ?? '');
			return fulfillData(route, confirms.length === 0 ? [OFFER] : []);
		}
	);
	await page.route(
		url => url.pathname === CONFIRM_PATH,
		route => {
			if (route.request().method() !== 'POST') return route.fallback();
			confirms.push((route.request().postDataJSON() ?? {}) as Record<string, unknown>);
			return fulfillData(route, POLICY);
		}
	);
	return { confirms, previews };
}

test.describe('Insurance premium recalculation', () => {
	test.use({ serviceWorkers: 'block', timezoneId: ZONE });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`a premium saved one month too high is shown next to its recalculation and saved only on confirm at ${width}px in ${theme}`, async ({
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
				const notice = page.getByTestId('premium-recalculation');
				await expect(notice).toBeVisible();
				await expect(notice).toContainText('$700.00');
				await expect(notice).toContainText('$600.00');
				expect(server.previews).toContain(ZONE);
				await notice.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `premium-recalculation-notice-${width}-${theme}`);

				await notice.getByRole('button', { name: 'Recalculate premium' }).click();
				const dialog = page.getByRole('alertdialog');
				await expect(dialog).toBeVisible();
				await expect(dialog.getByRole('row', { name: /^Premium/ })).toContainText('$700.00');
				await expect(dialog.getByRole('row', { name: /^Premium/ })).toContainText('$600.00');
				expect(server.confirms).toHaveLength(0);
				await capture(page, testInfo, `premium-recalculation-dialog-${width}-${theme}`);

				await dialog.getByRole('button', { name: 'Save recalculated premium' }).click();
				await expect.poll(() => server.confirms.length).toBe(1);
				expect(server.confirms[0]).toStrictEqual({
					timeZone: ZONE,
					revision: 'revision-1',
					storedPremium: 700,
					recalculatedPremium: 600
				});
				await expect(dialog).toBeHidden();
				await expect(page.getByTestId('premium-recalculation')).toHaveCount(0);
			});
		}
	}
});
