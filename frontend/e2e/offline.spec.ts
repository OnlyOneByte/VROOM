import { test, expect, type Page } from '@playwright/test';
import { E2E_USER, VEHICLE_CAMRY, addSessionCookie, mockApi } from './support/mock-api';
import { mockAnalytics } from './support/mock-analytics';

const PREVIEW = process.env['E2E_TARGET'] === 'preview';
const ANALYTICS_CHART = 'Running cost per month by category';

function savedReads(page: Page): Promise<string[]> {
	return page.evaluate(
		() =>
			new Promise<string[]>(resolve => {
				const open = indexedDB.open('vroom_read_cache');
				open.onupgradeneeded = () => open.transaction?.abort();
				open.onerror = () => resolve([]);
				open.onsuccess = () => {
					const db = open.result;
					if (!db.objectStoreNames.contains('reads')) return resolve([]);
					const keys = db.transaction('reads').objectStore('reads').getAllKeys();
					keys.onsuccess = () => {
						db.close();
						resolve(keys.result.map(key => String((key as string[])[1])));
					};
				};
			})
	);
}

test.describe('Offline expense entry', () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test('an expense saved offline shows on the list, and Add expense opens again with the cached vehicles', async ({
		page
	}) => {
		await page.goto('/expenses');
		await expect(page.getByRole('heading', { name: 'Expenses', exact: true })).toBeVisible();
		await page
			.getByRole('link', { name: /Add expense/i })
			.first()
			.click();
		await expect(page.getByRole('heading', { name: 'New expense' })).toBeVisible();
		await expect(page.getByLabel('Vehicle *')).toHaveText(VEHICLE_CAMRY.nickname);

		await page.route('**/api/v1/**', route => route.abort('internetdisconnected'));
		await expect(async () => {
			await page.evaluate(() => window.dispatchEvent(new Event('offline')));
			await expect(page.getByText('Offline mode - will sync when online')).toBeVisible({
				timeout: 1000
			});
		}).toPass({ timeout: 20_000 });

		await page.getByRole('radio', { name: 'Misc' }).click();
		await page.getByLabel('Amount *').fill('12.34');
		await page.getByRole('button', { name: 'Save expense' }).click();
		await expect(page.getByText('Expense saved offline. Will sync when online.')).toBeVisible();

		await expect(page).toHaveURL(/\/expenses$/);
		await expect(page.getByTestId('cached-data-notice')).toContainText("You're offline");
		const queued = page.getByTestId('expense-row').filter({ hasText: '$12.34' });
		await expect(queued).toHaveCount(1);
		await expect(queued).toContainText('Unsynced');
		await expect(page.getByText("Couldn't load expenses")).toHaveCount(0);

		await page
			.getByRole('link', { name: /Add expense/i })
			.first()
			.click();
		await expect(page.getByRole('heading', { name: 'New expense' })).toBeVisible();
		await expect(page.getByText("This page couldn't load")).toHaveCount(0);
		await expect(page.getByLabel('Vehicle *')).toHaveText(VEHICLE_CAMRY.nickname);
		await expect(page.getByText("Couldn't load your vehicles")).toHaveCount(0);
	});

	test('an entry the server rejected can be edited and synced instead of discarded', async ({
		page,
		context
	}) => {
		const rejected = {
			id: 'offline_1_rejected',
			clientId: 'client-rejected',
			vehicleId: VEHICLE_CAMRY.id,
			tags: [],
			category: 'misc',
			amount: 1_000_001,
			date: '2026-01-05T12:00:00.000Z',
			description: 'Bridge toll',
			timestamp: 1,
			synced: false,
			version: '3.0',
			needsAttention: true,
			attentionReason: 'Amount must be 1,000,000 or less'
		};
		await context.addInitScript(
			([key, row]) => {
				if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify([row]));
			},
			[`vroom_offline_expenses:${E2E_USER.id}`, rejected] as const
		);

		await page.goto('/expenses');
		const row = page.getByTestId('expense-row').filter({ hasText: 'Bridge toll' });
		await expect(row.getByText('Not saved: Amount must be 1,000,000 or less')).toBeVisible();
		await row.getByRole('link', { name: /^Edit .*1,000,001/ }).click();

		await expect(page.getByRole('heading', { name: 'Edit queued expense' })).toBeVisible();
		await expect(page.getByLabel('Amount *')).toHaveValue('1000001.00');
		await page.getByRole('button', { name: 'Save expense' }).click();
		await expect(page.locator('#amount-error')).toHaveText('Amount must be 1,000,000 or less');

		await page.getByLabel('Amount *').fill('6.50');
		await page.getByRole('button', { name: 'Save expense' }).click();
		await expect(page.getByText('Entry updated. Syncing it now.')).toBeVisible();
		await expect(page).toHaveURL(/\/expenses$/);
		await expect(page.getByText(/Needs attention \(/)).toHaveCount(0);
	});
});

test.describe('Opening the app offline', () => {
	test.skip(!PREVIEW, 'needs the service worker; run with E2E_TARGET=preview');

	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test('a visited page reloads offline, and an unvisited one shows the offline page', async ({
		page,
		context
	}) => {
		await page.goto('/dashboard');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await page.goto('/reminders');
		await expect(page.getByRole('heading', { name: 'Reminders', exact: true })).toBeVisible();

		await page.route('**/api/v1/**', route => route.abort('internetdisconnected'));
		await context.setOffline(true);

		await page.reload();
		await expect(page.getByRole('heading', { name: 'Reminders', exact: true })).toBeVisible();

		await page.goto('/insurance');
		await expect(page.getByRole('heading', { name: "You're offline" })).toBeVisible();
		await expect(page.getByRole('link', { name: 'Go to Dashboard' })).toHaveAttribute(
			'href',
			'/dashboard'
		);
	});

	test('the dashboard, trips and reminders open offline without ever being visited', async ({
		page,
		context
	}) => {
		await page.goto('/insurance');
		await page.evaluate(() => navigator.serviceWorker.ready);
		for (const path of ['/dashboard', '/trips', '/reminders']) {
			await expect
				.poll(() =>
					page.evaluate(async p => !!(await caches.match(`${location.origin}${p}`)), path)
				)
				.toBe(true);
		}

		await context.route('**/api/v1/**', route => route.abort('internetdisconnected'));
		await context.setOffline(true);

		const coldStart = await context.newPage();
		for (const [path, heading] of [
			['/dashboard', 'Dashboard'],
			['/trips', 'Trips'],
			['/reminders', 'Reminders']
		] as const) {
			await coldStart.goto(path);
			await expect(coldStart.getByRole('heading', { name: heading, exact: true })).toBeVisible();
			await expect(coldStart.getByRole('heading', { name: "You're offline" })).toHaveCount(0);
		}
	});

	test('a car page opens offline after the dashboard listed it, without ever being visited', async ({
		page,
		context
	}) => {
		const vehiclePath = `/vehicles/${VEHICLE_CAMRY.id}`;
		await page.goto('/dashboard');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await expect(page.getByText(`${VEHICLE_CAMRY.year} Toyota Camry`).first()).toBeVisible();
		await expect
			.poll(() =>
				page.evaluate(async p => !!(await caches.match(`${location.origin}${p}`)), vehiclePath)
			)
			.toBe(true);

		await context.route('**/api/v1/**', route => route.abort('internetdisconnected'));
		await context.setOffline(true);

		const coldStart = await context.newPage();
		await coldStart.goto(vehiclePath);
		const name = new RegExp(VEHICLE_CAMRY.nickname);
		await expect(coldStart.getByRole('heading', { level: 1, name })).toBeVisible();
		await expect(coldStart.getByRole('heading', { name: "You're offline" })).toHaveCount(0);
	});

	test('the dashboard and expenses show what this device saved when reopened offline', async ({
		page,
		context
	}) => {
		await page.goto('/dashboard');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await expect(page.getByText(`${VEHICLE_CAMRY.year} Toyota Camry`).first()).toBeVisible();
		await page.goto('/expenses');
		await expect(page.getByRole('heading', { name: 'Expenses', exact: true })).toBeVisible();
		await expect(page.getByTestId('cached-data-notice')).toHaveCount(0);
		await expect
			.poll(async () =>
				(await savedReads(page)).filter(url => /^\/(expenses|vehicles)\?/.test(url))
			)
			.toEqual(
				expect.arrayContaining([
					expect.stringContaining('sortBy='),
					expect.stringContaining('archived=')
				])
			);

		await context.route('**/api/v1/**', route => route.abort('internetdisconnected'));
		await context.setOffline(true);

		const coldStart = await context.newPage();
		await coldStart.goto('/dashboard');
		await expect(coldStart.getByTestId('cached-data-notice')).toContainText("You're offline");
		await expect(coldStart.getByText(`${VEHICLE_CAMRY.year} Toyota Camry`).first()).toBeVisible();
		await expect(coldStart.getByText("Couldn't load the dashboard")).toHaveCount(0);

		await coldStart.goto('/expenses');
		await expect(coldStart.getByTestId('cached-data-notice')).toBeVisible();
		await expect(coldStart.getByText("Couldn't load expenses")).toHaveCount(0);
	});

	test('reminders, trips and insurance show what this device saved when reopened offline', async ({
		page,
		context
	}) => {
		await page.goto('/dashboard');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		for (const [path, heading, reads] of [
			['/reminders', 'Reminders', ['/reminders', '/reminders/notifications']],
			['/trips', 'Trips', ['/trips', '/trips/summary']],
			['/insurance', 'Insurance', ['/insurance']]
		] as const) {
			await page.goto(path);
			await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
			await expect
				.poll(async () => (await savedReads(page)).map(url => url.split('?', 1)[0]))
				.toEqual(expect.arrayContaining([...reads]));
		}
		await expect(page.getByText('State Farm').first()).toBeVisible();

		await context.route('**/api/v1/**', route => route.abort('internetdisconnected'));
		await context.setOffline(true);

		const coldStart = await context.newPage();
		for (const [path, heading] of [
			['/reminders', 'Reminders'],
			['/trips', 'Trips'],
			['/insurance', 'Insurance']
		] as const) {
			await coldStart.goto(path);
			await expect(coldStart.getByRole('heading', { name: heading, exact: true })).toBeVisible();
			await expect(coldStart.getByTestId('cached-data-notice')).toContainText("You're offline");
			await expect(coldStart.getByText(`Couldn't load ${heading.toLowerCase()}`)).toHaveCount(0);
		}
		await expect(coldStart.getByText('State Farm').first()).toBeVisible();
	});

	test('analytics and a vehicle page show what this device saved when reopened offline', async ({
		page,
		context
	}) => {
		const vehiclePath = `/vehicles/${VEHICLE_CAMRY.id}`;
		const vehicleHeading = { level: 1, name: new RegExp(VEHICLE_CAMRY.nickname) } as const;
		await page.goto('/dashboard');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await mockAnalytics(page);

		await page.goto('/analytics');
		await expect(page.getByRole('heading', { level: 1, name: 'Analytics' })).toBeVisible();
		await expect(page.getByRole('heading', { name: ANALYTICS_CHART })).toBeVisible();
		await expect
			.poll(async () => (await savedReads(page)).map(url => url.split('?', 1)[0]))
			.toContain('/analytics/query');

		await page.goto(vehiclePath);
		await expect(page.getByRole('heading', vehicleHeading)).toBeVisible();
		await expect
			.poll(async () => (await savedReads(page)).map(url => url.split('?', 1)[0]))
			.toContain(vehiclePath);

		await context.route('**/api/v1/**', route => route.abort('internetdisconnected'));
		await context.setOffline(true);

		const coldStart = await context.newPage();
		await coldStart.goto('/analytics');
		await expect(coldStart.getByTestId('cached-data-notice')).toContainText("You're offline");
		await expect(coldStart.getByRole('heading', { name: ANALYTICS_CHART })).toBeVisible();

		await coldStart.goto(vehiclePath);
		await expect(coldStart.getByRole('heading', vehicleHeading)).toBeVisible();
		await expect(coldStart.getByTestId('cached-data-notice')).toContainText("You're offline");
		await expect(coldStart.getByTestId('vehicle-offline-notice')).toHaveCount(0);
		await expect(coldStart.getByRole('link', { name: /Edit/ })).toHaveCount(0);
		await expect(coldStart.getByText("Couldn't load this vehicle")).toHaveCount(0);
	});

	test('Add expense lists the vehicles offline even if it was never opened online', async ({
		page,
		context
	}) => {
		await page.goto('/dashboard');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await expect(page.getByText(`${VEHICLE_CAMRY.year} Toyota Camry`).first()).toBeVisible();

		await context.route('**/api/v1/**', route => route.abort('internetdisconnected'));
		await context.setOffline(true);

		const coldStart = await context.newPage();
		await coldStart.goto('/expenses/new');
		await expect(coldStart.getByRole('heading', { name: 'New expense' })).toBeVisible();
		await expect(coldStart.getByLabel('Vehicle *')).toHaveText(VEHICLE_CAMRY.nickname);
		await expect(coldStart.getByText("Couldn't load your vehicles")).toHaveCount(0);

		await coldStart.getByRole('radio', { name: 'Fuel' }).click();
		await expect(coldStart.getByTestId('odometer-check-deferred')).toBeVisible();
		await expect(coldStart.getByText("this fill-up can't be saved yet")).toHaveCount(0);
	});
});
