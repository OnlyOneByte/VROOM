import { test, expect, type Page } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const VEHICLE = '/vehicles/vehicle-camry';

function gate() {
	let open: () => void = () => {};
	const opened = new Promise<void>(resolve => (open = resolve));
	return { opened, open: () => open() };
}

async function holdVehicleLists(page: Page, post: 'slow' | 'quick') {
	const lists = gate();
	const saving = gate();
	const posted = gate();
	const recentHeld = gate();
	const tabHeld = gate();
	let saved = false;
	let markAnswered: () => void = () => {};
	const answered = new Promise<void>(resolve => (markAnswered = resolve));
	page.on('response', response => {
		const { pathname } = new URL(response.url());
		if (pathname === '/api/v1/expenses' && response.request().method() === 'POST') markAnswered();
	});
	await page.route(
		url => url.pathname === '/api/v1/expenses',
		async route => {
			if (route.request().method() === 'POST') {
				saved = true;
				posted.open();
				if (post === 'slow') await saving.opened;
				return route.fallback();
			}
			const query = new URL(route.request().url()).searchParams;
			if (post === 'quick') {
				if (saved && query.get('vehicleId') === 'vehicle-camry') await lists.opened;
			} else if (query.get('vehicleId') === 'vehicle-camry' && query.has('sortBy')) {
				(query.get('limit') === '3' ? recentHeld : tabHeld).open();
				await lists.opened;
			}
			return route.fallback();
		}
	);
	const release = () => {
		lists.open();
		saving.open();
	};
	return {
		release,
		saved: () => saved,
		answered,
		posted: posted.opened,
		recentHeld: recentHeld.opened,
		tabHeld: tabHeld.opened
	};
}

async function saveFromVehicle(page: Page) {
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto(`/expenses/new?vehicleId=vehicle-camry&returnTo=${VEHICLE}`);
	await page.getByRole('radio', { name: 'Misc' }).click();
	await page.getByLabel('Amount *').fill('12.34');
	await page.getByRole('button', { name: /More details/ }).click();
	await page.getByLabel('Description (optional)').fill('Car wash on Elm');
	await page.getByRole('button', { name: 'Save expense' }).click();
	await expect(page).toHaveURL(url => url.pathname === VEHICLE);
}

async function reopenOnceSynced(page: Page, answered: Promise<void>) {
	await answered;
	await expect(
		page.getByRole('button', { name: /^Sync status: (Synced|Up to date)$/ }).first()
	).toBeVisible();
	await page.getByRole('link', { name: 'Garage' }).first().click();
	await expect(page).toHaveURL(/\/vehicles$/);
	await page
		.getByRole('link', { name: /Daily Driver/ })
		.first()
		.click();
	await expect(page).toHaveURL(new RegExp(`${VEHICLE}$`));
}

test.describe("A new expense shows on its vehicle's page before the page's lists load", () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	for (const post of ['slow', 'quick'] as const) {
		const state = post === 'slow' ? 'still saving' : 'just synced';
		test(`a ${state} row is in the Recent card and the Expenses tab while their fetches are held`, async ({
			page
		}) => {
			const lists = await holdVehicleLists(page, post);
			await saveFromVehicle(page);
			if (post === 'slow') {
				await lists.posted;
				await lists.recentHeld;
			} else {
				await reopenOnceSynced(page, lists.answered);
				expect(lists.saved()).toBe(true);
			}

			const recent = page.locator('section, div').filter({
				has: page.getByRole('heading', { name: 'Recent expenses' })
			});
			await expect(recent.getByText('Car wash on Elm').first()).toBeVisible();
			await expect(recent.getByText('Unsynced')).toHaveCount(post === 'slow' ? 1 : 0);

			await page.getByRole('tab', { name: 'Expenses' }).click();
			if (post === 'slow') await lists.tabHeld;
			const tab = page.getByRole('tabpanel', { name: 'Expenses' });
			await expect(tab.getByTestId('expense-ledger').getByText('Car wash on Elm')).toBeVisible();
			await expect(tab.getByRole('heading', { name: '1 expense', exact: true })).toBeVisible();

			lists.release();
		});
	}
});

test.describe("A car's first expense shows instead of the empty overview", () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page, { expenses: [] });
		await page.route(
			url => url.pathname === '/api/v1/expenses/summary',
			route =>
				fulfillData(route, {
					totalAmount: 0,
					expenseCount: 0,
					monthlyAverage: 0,
					recentAmount: 0,
					categoryBreakdown: [],
					monthlyTrend: []
				})
		);
	});

	for (const post of ['slow', 'quick'] as const) {
		const state = post === 'slow' ? 'still saving' : 'just synced';
		test(`a ${state} first expense replaces "no expenses yet" on the overview`, async ({
			page
		}) => {
			const lists = await holdVehicleLists(page, post);
			await saveFromVehicle(page);
			if (post === 'quick') await reopenOnceSynced(page, lists.answered);

			const overview = page.getByRole('tabpanel', { name: 'Overview' });
			await expect(overview.getByRole('heading', { name: 'Recent expenses' })).toBeVisible();
			await expect(overview.getByText('Car wash on Elm')).toBeVisible();
			await expect(overview.getByText('Unsynced')).toHaveCount(post === 'slow' ? 1 : 0);
			await expect(
				overview.getByText('Start tracking expenses for this vehicle to see insights and trends')
			).toHaveCount(0);
		});
	}
});
