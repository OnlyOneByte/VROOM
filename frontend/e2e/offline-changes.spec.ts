import { test, expect, type Page, type Request, type Route } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const OIL_PATH = '/api/v1/expenses/expense-maint';
const SEEN = '2024-03-10T12:00:00.000Z';
const NEWER = '2024-03-12T09:00:00.000Z';
const COLD_SERVER_MS = 60_000;

const serverOil = (over: Record<string, unknown> = {}) => ({
	id: 'expense-maint',
	vehicleId: 'vehicle-camry',
	userId: 'user-e2e',
	category: 'maintenance',
	expenseAmount: 89.99,
	date: '2024-03-10T12:00:00.000Z',
	description: 'Oil change',
	tags: [],
	createdAt: SEEN,
	updatedAt: NEWER,
	...over
});

const changedElsewhere = (route: Route) =>
	route.fulfill({
		status: 409,
		json: {
			success: false,
			error: {
				code: 'EXPENSE_CHANGED',
				message: 'This expense changed',
				details: { updatedAt: NEWER }
			}
		}
	});

async function watchOil(page: Page) {
	const writes: Request[] = [];
	await page.route(
		url => url.pathname === OIL_PATH,
		async route => {
			const request = route.request();
			if (request.method() === 'GET') {
				return fulfillData(route, serverOil({ expenseAmount: 95, description: 'Done by Sam' }));
			}
			writes.push(request);
			if (request.method() === 'DELETE') return fulfillData(route, { success: true });
			const body = request.postDataJSON() as Record<string, unknown>;
			return fulfillData(route, serverOil({ ...body, updatedAt: '2024-03-13T00:00:00.000Z' }));
		}
	);
	return writes;
}

const abortApi = (route: Route) => route.abort('internetdisconnected');

async function goOffline(page: Page) {
	await page.route('**/api/v1/**', abortApi);
	await page.evaluate(() => window.dispatchEvent(new Event('offline')));
}

async function goOnline(page: Page) {
	await page.unroute('**/api/v1/**', abortApi);
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
}

const oilRow = (page: Page) => page.getByTestId('expense-row').filter({ hasText: 'Oil change' });

async function openOilRow(page: Page) {
	await oilRow(page)
		.getByRole('button', { name: /Oil change/ })
		.click();
}

async function editOilOffline(page: Page, amount: string) {
	await openOilRow(page);
	await oilRow(page).getByRole('link', { name: 'Edit', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Edit expense', level: 1 })).toBeVisible();
	await expect(page.getByLabel('Amount *')).toHaveValue('89.99');
	await page.getByLabel('Amount *').fill(amount);
	await page.getByRole('button', { name: 'Save changes' }).click();
	await expect(
		page.getByText("Changes saved offline. They'll sync when you're back online.")
	).toBeVisible();
	await expect(page).toHaveURL(url => url.pathname === '/expenses');
}

async function deleteOil(page: Page) {
	await openOilRow(page);
	await oilRow(page).getByRole('button', { name: 'Delete', exact: true }).click();
	const dialog = page.getByRole('alertdialog', { name: 'Delete expense?' });
	await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
}

test.describe('Changing a synced expense while offline', () => {
	test.beforeEach(async ({ page, context }) => {
		test.slow(true, 'a cold dev server compiles the list and edit routes on first use');
		await addSessionCookie(context);
		await mockApi(page);
		await page.goto('/expenses');
		await expect(oilRow(page)).toBeVisible({ timeout: COLD_SERVER_MS });
	});

	test('an edit made offline opens from the list, shows as Unsynced, and syncs only the change', async ({
		page
	}) => {
		const writes = await watchOil(page);
		await goOffline(page);

		await editOilOffline(page, '120.00');

		await expect(oilRow(page).getByText('$120.00')).toBeVisible();
		await expect(oilRow(page).getByText('Unsynced')).toBeVisible();
		expect(writes).toHaveLength(0);

		await goOnline(page);
		await expect.poll(() => writes.length, { timeout: 15_000 }).toBe(1);
		const body = writes[0]!.postDataJSON() as Record<string, unknown>;
		expect(body).toMatchObject({ expenseAmount: 120, expectedUpdatedAt: SEEN });
		expect(body).not.toHaveProperty('description');
		await expect(oilRow(page).getByText('Unsynced')).toHaveCount(0);
		await expect(oilRow(page).getByText('$120.00')).toBeVisible();
		await expect(page.getByText('$165.50')).toBeVisible();
		await expect(page.getByText('$135.49')).toHaveCount(0);
	});

	test('a change queued before a reload is sent once the reloaded page is back online', async ({
		page
	}) => {
		const writes = await watchOil(page);
		await goOffline(page);
		await editOilOffline(page, '120.00');

		await page.reload();
		await expect(page.getByRole('heading', { name: 'Expenses', exact: true })).toBeVisible();
		expect(writes).toHaveLength(0);

		await goOnline(page);
		await expect.poll(() => writes.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
		expect(writes.at(-1)!.postDataJSON()).toMatchObject({ expenseAmount: 120 });
	});

	test('a delete made offline keeps its Undo window, then waits and syncs on reconnect', async ({
		page
	}) => {
		const writes = await watchOil(page);
		await goOffline(page);

		await deleteOil(page);
		await expect(oilRow(page)).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
		await expect(
			page.getByText("You're offline, so the delete will sync when you're back online.")
		).toBeVisible({ timeout: 15_000 });
		await expect(oilRow(page)).toHaveCount(0);
		await expect(page.getByText('1 expense across 2 vehicles')).toBeVisible();
		await expect(page.getByText('$135.49')).toHaveCount(0);
		expect(writes).toHaveLength(0);

		await goOnline(page);
		await expect.poll(() => writes.length, { timeout: 15_000 }).toBe(1);
		expect(writes[0]!.method()).toBe('DELETE');
		expect(writes[0]!.url()).toContain(`expectedUpdatedAt=${encodeURIComponent(SEEN)}`);
		await expect(oilRow(page)).toHaveCount(0);
	});

	test('an offline delete the server refuses comes back as Not deleted, and Retry sends it again', async ({
		page
	}) => {
		const writes: Request[] = [];
		await page.route(
			url => url.pathname === OIL_PATH,
			route => {
				if (route.request().method() !== 'DELETE') return route.fallback();
				writes.push(route.request());
				if (writes.length > 1) return fulfillData(route, { success: true });
				return route.fulfill({
					status: 400,
					json: { success: false, error: { code: 'ValidationError', message: 'Part of a split' } }
				});
			}
		);
		await goOffline(page);
		await deleteOil(page);
		await expect(page.getByText("You're offline, so the delete will sync")).toBeVisible({
			timeout: 15_000
		});

		await goOnline(page);
		const row = oilRow(page);
		await expect(row.getByText(/^Not deleted:/)).toBeVisible({ timeout: 15_000 });
		await row.getByRole('button', { name: /^Retry deleting/ }).click();

		await expect.poll(() => writes.length, { timeout: 15_000 }).toBe(2);
		await expect(oilRow(page)).toHaveCount(0);
	});

	test('an offline delete the server keeps refusing can be dropped, keeping the expense', async ({
		page
	}) => {
		const writes: Request[] = [];
		await page.route(
			url => url.pathname === OIL_PATH,
			route => {
				if (route.request().method() !== 'DELETE') return route.fallback();
				writes.push(route.request());
				return route.fulfill({
					status: 400,
					json: { success: false, error: { code: 'ValidationError', message: 'Part of a split' } }
				});
			}
		);
		await goOffline(page);
		await deleteOil(page);
		await expect(page.getByText("You're offline, so the delete will sync")).toBeVisible({
			timeout: 15_000
		});
		await goOnline(page);
		const row = oilRow(page);
		await expect(row.getByText(/^Not deleted:/)).toBeVisible({ timeout: 15_000 });

		await row.getByRole('button', { name: /and drop the offline delete/ }).click();
		const dialog = page.getByRole('alertdialog', { name: 'Keep this expense?' });
		await expect(dialog).toBeVisible();
		await dialog.getByRole('button', { name: 'Keep expense' }).click();

		await expect(row.getByText(/^Not deleted:/)).toHaveCount(0);
		await expect(row.getByText('$89.99')).toBeVisible();
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await page.waitForTimeout(3000);
		expect(writes).toHaveLength(1);
	});

	test('an offline edit the server refuses shows Retry, and Retry sends it again', async ({
		page
	}) => {
		const writes = await watchOil(page);
		await page.route(
			url => url.pathname === OIL_PATH,
			async route => {
				if (route.request().method() !== 'PUT' || writes.length > 0) return route.fallback();
				writes.push(route.request());
				return route.fulfill({
					status: 400,
					json: {
						success: false,
						error: { code: 'ValidationError', message: 'Amount is too large' }
					}
				});
			}
		);
		await goOffline(page);
		await editOilOffline(page, '120.00');

		await goOnline(page);
		const row = oilRow(page);
		await expect(row.getByText(/^Changes not saved:/)).toBeVisible({ timeout: 15_000 });
		await row.getByRole('button', { name: /^Retry saving changes/ }).click();

		await expect.poll(() => writes.length, { timeout: 15_000 }).toBe(2);
		await expect(row.getByText(/^Changes not saved:/)).toHaveCount(0);
	});

	test('an offline edit that meets a newer server copy asks, and Keep my edit sends it on that copy', async ({
		page
	}) => {
		const writes = await watchOil(page);
		await page.route(
			url => url.pathname === OIL_PATH,
			route => {
				if (route.request().method() !== 'PUT' || writes.length > 0) return route.fallback();
				writes.push(route.request());
				return changedElsewhere(route);
			}
		);
		await goOffline(page);
		await editOilOffline(page, '120.00');

		await goOnline(page);
		const dialog = page.getByRole('dialog', { name: 'Sync conflict detected' });
		await expect(dialog).toBeVisible({ timeout: 15_000 });
		await expect(dialog.getByText('Changed on the server too')).toBeVisible();
		await expect(dialog.getByText('$120.00')).toBeVisible();
		await expect(dialog.getByText('$95.00')).toBeVisible();
		await dialog.getByRole('button', { name: /Keep my edit/ }).click();

		await expect.poll(() => writes.length, { timeout: 15_000 }).toBe(2);
		expect(writes[1]!.postDataJSON()).toMatchObject({
			expenseAmount: 120,
			expectedUpdatedAt: NEWER
		});
	});

	test('an offline delete that meets a newer server copy asks, and Delete it anyway deletes that copy', async ({
		page
	}) => {
		const writes: Request[] = [];
		await page.route(
			url => url.pathname === OIL_PATH,
			route => {
				const request = route.request();
				if (request.method() === 'GET')
					return fulfillData(route, serverOil({ description: 'Done by Sam' }));
				writes.push(request);
				return writes.length === 1
					? changedElsewhere(route)
					: fulfillData(route, { success: true });
			}
		);
		await goOffline(page);
		await deleteOil(page);
		await expect(page.getByText("You're offline, so the delete will sync")).toBeVisible({
			timeout: 15_000
		});

		await goOnline(page);
		const dialog = page.getByRole('dialog', { name: 'Sync conflict detected' });
		await expect(dialog).toBeVisible({ timeout: 15_000 });
		await expect(dialog.getByText('Changed after you deleted it')).toBeVisible();
		await dialog.getByRole('button', { name: /Delete it anyway/ }).click();

		await expect.poll(() => writes.length, { timeout: 15_000 }).toBe(2);
		expect(writes[1]!.url()).toContain(`expectedUpdatedAt=${encodeURIComponent(NEWER)}`);
	});
});

test('an expense not on this device says it needs a connection instead of spinning', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	await context.addInitScript(() =>
		Object.defineProperty(Navigator.prototype, 'onLine', { get: () => false })
	);
	await page.route('**/api/v1/expenses/expense-maint', abortApi);

	await page.goto('/expenses/expense-maint/edit?returnTo=/expenses');

	await expect(page.getByText('Needs a connection to open this expense')).toBeVisible();
	await expect(
		page.getByText("This expense isn't saved on this device.", { exact: false })
	).toBeVisible();
	await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
});

test.describe('With the service worker and no network at all', () => {
	test.skip(
		process.env['E2E_TARGET'] !== 'preview',
		'needs the service worker; run with E2E_TARGET=preview'
	);

	test('the edit page opens from the list, with its code served from the cache', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.goto('/expenses');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await expect(oilRow(page)).toBeVisible();

		await context.route('**/api/v1/**', abortApi);
		await context.setOffline(true);

		await openOilRow(page);
		await oilRow(page).getByRole('link', { name: 'Edit', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Edit expense', level: 1 })).toBeVisible();
		await expect(page.getByLabel('Amount *')).toHaveValue('89.99');
	});
	test('an expense saved right after an offline reload is sent once the device is back online', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await mockApi(page);
		const posts: string[] = [];
		page.on('request', request => {
			if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/expenses') {
				posts.push(request.url());
			}
		});
		await page.goto('/expenses');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await expect(oilRow(page)).toBeVisible();

		await context.route('**/api/v1/**', abortApi);
		await context.setOffline(true);
		await page.reload();
		await expect(page.getByRole('heading', { name: 'Expenses', exact: true })).toBeVisible();
		await page
			.getByRole('link', { name: /Add expense/i })
			.first()
			.click();
		await expect(page.getByRole('heading', { name: 'New expense' })).toBeVisible();
		await page.getByRole('radio', { name: 'Misc' }).click();
		await page.getByLabel('Amount *').fill('12.34');
		await page.getByRole('button', { name: 'Save expense' }).click();
		await expect(page.getByText('Expense saved offline. Will sync when online.')).toBeVisible();
		expect(posts).toHaveLength(0);

		await context.unroute('**/api/v1/**', abortApi);
		await context.setOffline(false);
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect.poll(() => posts.length, { timeout: 30_000 }).toBe(1);
	});
});
