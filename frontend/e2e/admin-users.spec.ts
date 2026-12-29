import { expect, type Route, test } from '@playwright/test';
import { scanA11y } from './support/axe';
import {
	addSessionCookie,
	ADMIN_ACCOUNTS,
	fulfillData,
	mockApi,
	mockServerAdmin
} from './support/mock-api';

test('an admin finds Users under More and signs an account out everywhere', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	await mockServerAdmin(page);
	const ended: string[] = [];
	await page.route('**/api/v1/admin/users/*/sessions/end', route => {
		ended.push(route.request().url());
		return fulfillData(route, { id: 'user-sam', ended: 2 });
	});

	await page.goto('/dashboard');
	await page.getByRole('button', { name: 'More' }).last().click();
	await page.getByRole('link', { name: 'Admin' }).click();
	await expect(page).toHaveURL(/\/admin\/users$/);
	await expect(page.getByRole('link', { name: 'Users' })).toHaveAttribute('aria-current', 'page');

	await page.getByRole('button', { name: /^Waiting 1/ }).click();
	await expect(page.getByText('kim@example.com')).toBeVisible();
	await expect(page.getByText('sam@example.com')).toHaveCount(0);
	await page.getByRole('button', { name: /^All 4/ }).click();

	await page.getByRole('button', { name: 'Manage sam@example.com' }).click();
	const sheet = page.getByTestId('manage-account');
	await expect(sheet.getByText('2 active')).toBeVisible();
	await sheet.getByRole('button', { name: 'Sign out everywhere' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out everywhere' }).click();
	await expect.poll(() => ended).toHaveLength(1);
	expect(ended[0]).toContain('/admin/users/user-sam/sessions/end');
});

test('an admin opens the Audit log tab and filters it by what happened', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	await mockServerAdmin(page);
	await page.goto('/admin/users');
	await page.getByRole('link', { name: 'Audit log' }).click();
	await expect(page).toHaveURL(/\/admin\/audit$/);
	await expect(page.getByText('Morgan Lee turned off')).toBeVisible();
	await expect(page.getByText('Sign-up set to Approval')).toBeVisible();

	await page.getByLabel('What happened').click();
	await page.getByRole('option', { name: 'Account turned off' }).click();
	await expect(page.getByText('Sign-up set to Approval')).toHaveCount(0);
	await expect(page.getByText('Morgan Lee turned off')).toBeVisible();

	await page.getByRole('button', { name: 'Clear filters' }).click();
	await expect(page.getByText('Sign-up set to Approval')).toBeVisible();
});

test('an admin turns the demo garage on, and a locked feature cannot be changed', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	await mockServerAdmin(page);
	await page.goto('/admin/settings');
	const demo = page.getByRole('switch', { name: 'Demo garage' });
	await expect(demo).toHaveAttribute('aria-checked', 'false');
	await demo.click();
	await expect(demo).toHaveAttribute('aria-checked', 'true');
	await expect(page.getByText('Demo garage turned on. It is ready in a moment.')).toBeVisible();
	await expect(page.getByRole('switch', { name: 'Community stats' })).toBeDisabled();
	await expect(page.getByText('Set by COMMUNITY_STATS on the server.')).toBeVisible();
});

test('an admin limits the private network to a list, then follows the environment again', async ({
	page,
	context
}, testInfo) => {
	await addSessionCookie(context);
	await mockApi(page);
	await mockServerAdmin(page);
	await page.goto('/admin/settings');
	const card = page.getByTestId('private-network');
	await expect(card.getByText('Follows the environment.')).toBeVisible();
	await card.getByLabel('Allowed addresses').fill('192.168.1.20:9000\nnas.home.lan');
	await card.getByRole('button', { name: 'Save list' }).click();
	await expect(page.getByText('Private network list saved')).toBeVisible();
	await expect(card.getByText('Limited to the list below.')).toBeVisible();
	await expect(card.getByRole('button', { name: 'Save list' })).toBeDisabled();
	expect((await scanA11y(page, testInfo, 'admin-private-network')).ids).toEqual([]);
	await card.getByRole('button', { name: 'Follow the environment' }).click();
	await expect(card.getByText('Follows the environment.')).toBeVisible();
	await expect(card.getByLabel('Allowed addresses')).toHaveValue('');
});

test('a health-only admin lands on Health and reads the server state', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	await mockServerAdmin(page);
	await page.route('**/api/v1/auth/capabilities', route =>
		fulfillData(route, { permissions: [], roles: [], rules: [['server.health.read', 'all']] })
	);
	await page.goto('/admin');
	await expect(page).toHaveURL(/\/admin\/health$/);
	await expect(page.getByRole('link', { name: 'Users' })).toHaveCount(0);

	const server = page.getByRole('region', { name: 'Server' });
	await expect(server).toContainText('1.0.0');
	await expect(server).toContainText('SQLite');
	await expect(server).toContainText('2 h 5 min');
	await expect(server).toContainText('Google');
	const jobs = page.getByTestId('health-jobs');
	await expect(jobs.getByRole('listitem').filter({ hasText: 'Photo sync' })).toContainText(
		'Check the server log.'
	);
	await expect(jobs.getByRole('listitem').filter({ hasText: 'Community stats' })).toContainText(
		'Off on this server'
	);
	const providers = page.getByTestId('health-providers');
	const storage = providers.getByRole('listitem').filter({ hasText: 'Storage · WebDAV' });
	await expect(storage).toContainText(/2 working\s*·\s*1\s+needs attention/);
	const ai = providers.getByRole('listitem').filter({ hasText: 'AI assistant · OpenAI' });
	await expect(ai).toContainText('0 working · 1 turned off');
});

test('the old server settings address opens Server settings', async ({ page, context }) => {
	await addSessionCookie(context);
	await mockApi(page);
	await page.goto('/settings/server');
	await expect(page).toHaveURL(/\/admin\/settings$/);
	await expect(page.getByRole('heading', { level: 1, name: 'Admin' })).toBeVisible();
	await expect(page.getByRole('link', { name: 'Server settings' })).toHaveAttribute(
		'aria-current',
		'page'
	);
});

test('on a 375px phone an admin deletes the account they confirmed, without sideways scrolling', async ({
	page,
	context
}, testInfo) => {
	const unbroken = 'W'.repeat(64);
	const sharee = 'K'.repeat(64);
	await addSessionCookie(context);
	await mockApi(page);
	await mockServerAdmin(page);
	await page.route('**/api/v1/auth/capabilities', route =>
		fulfillData(route, {
			permissions: [],
			roles: [],
			rules: [
				['server.users.read', 'all'],
				['server.users.delete', 'all']
			]
		})
	);
	await page.route('**/api/v1/admin/users', route =>
		fulfillData(
			route,
			ADMIN_ACCOUNTS.map(account =>
				account.id === 'user-sam' ? { ...account, displayName: unbroken } : account
			)
		)
	);
	const shared = {
		id: 'car/../shared',
		name: '2019 Honda Fit',
		addedAt: 1_614_859_200,
		people: 3,
		invites: 0,
		sharedWith: [
			{ id: 'user-kim', name: sharee },
			{ id: 'user-morgan', name: 'Morgan Lee' }
		],
		offeredTo: null as string | null,
		archived: false
	};
	const ended = { ...shared, id: 'car-ended', people: 0, sharedWith: [], addedAt: null };
	const preview = {
		graceDays: 7,
		dueAt: null,
		sharedVehicleCount: 2,
		removes: { vehicles: 2, expenses: 41, photos: 3, trips: 0, insurancePolicies: 1 },
		sharedCars: [shared, ended] as (typeof shared)[]
	};
	const carRequests: { method: string; url: string; body: unknown }[] = [];
	const answerCar = (route: Route) => {
		const request = route.request();
		carRequests.push({
			method: request.method(),
			url: request.url(),
			body: request.method() === 'POST' ? request.postDataJSON() : null
		});
		if (request.method() === 'POST') {
			preview.sharedVehicleCount = 0;
			preview.sharedCars = [];
		} else {
			preview.sharedVehicleCount = 1;
			preview.sharedCars = [shared];
		}
		return fulfillData(route, null);
	};
	await page.route('**/api/v1/admin/users/*/deletion/hand-over', answerCar);
	await page.route(url => url.pathname.endsWith('/deletion/car'), answerCar);
	const scheduled: { url: string; body: unknown }[] = [];
	await page.route('**/api/v1/admin/users/*/deletion', route => {
		if (route.request().method() === 'GET') return fulfillData(route, preview);
		scheduled.push({ url: route.request().url(), body: route.request().postDataJSON() });
		return fulfillData(route, { id: 'user-sam', requestedAt: 1_710_000_000, dueAt: 1_710_604_800 });
	});
	await page.setViewportSize({ width: 375, height: 812 });
	const overflow = () =>
		page.evaluate(() => {
			const sideways = document.documentElement.scrollWidth - window.innerWidth;
			const boxes = [
				...document.querySelectorAll(
					'[data-testid="manage-account"], [data-testid="admin-delete-account"], [role="alertdialog"]'
				)
			];
			return Math.max(sideways, ...boxes.map(box => box.scrollWidth - box.clientWidth));
		});
	const accessible = async (label: string) =>
		expect((await scanA11y(page, testInfo, label)).ids).toEqual([]);

	await page.goto('/admin/users');
	await page.getByRole('button', { name: 'Manage sam@example.com' }).click();
	const sheet = page.getByTestId('manage-account');
	await expect(sheet.getByRole('button', { name: 'Turn off' })).toHaveCount(0);
	await sheet.getByRole('button', { name: 'Delete account' }).click();
	const dialog = page.getByTestId('admin-delete-account');
	await expect(dialog.getByTestId('admin-delete-counts')).toBeVisible();
	expect(await overflow()).toBeLessThanOrEqual(1);
	await accessible('admin-delete-counts');

	await dialog.getByRole('button', { name: 'Continue' }).click();
	await expect(dialog.getByTestId('admin-delete-shared-car')).toHaveCount(2);
	expect(await overflow()).toBeLessThanOrEqual(1);
	await accessible('admin-delete-shared-cars');

	await dialog.getByRole('button', { name: 'Delete 2019 Honda Fit', exact: true }).click();
	const confirmCar = page.getByRole('alertdialog');
	await expect(confirmCar.getByTestId('admin-delete-car-choice')).toContainText(unbroken);
	expect(await overflow()).toBeLessThanOrEqual(1);
	await accessible('admin-delete-car-confirm');
	await confirmCar.getByRole('button', { name: 'Delete car' }).click();
	await expect(dialog.getByTestId('admin-delete-shared-car')).toHaveCount(1);

	await dialog.getByRole('button', { name: `Hand over to ${sharee}` }).click();
	await expect(confirmCar.getByTestId('admin-delete-car-choice')).toContainText(sharee);
	expect(await overflow()).toBeLessThanOrEqual(1);
	await accessible('admin-delete-hand-over-confirm');
	await confirmCar.getByRole('button', { name: 'Send offer' }).click();
	await expect(dialog.getByTestId('admin-delete-no-shared')).toBeVisible();
	const removed = new URL(carRequests[0]?.url ?? 'https://invalid');
	expect(carRequests[0]?.method).toBe('DELETE');
	expect(removed.pathname).toBe('/api/v1/admin/users/user-sam/deletion/car');
	expect(removed.searchParams.get('vehicleId')).toBe('car-ended');
	expect(carRequests[1]).toMatchObject({
		method: 'POST',
		body: { vehicleId: 'car/../shared', toUserId: 'user-kim' }
	});

	await dialog.getByRole('button', { name: 'Continue' }).click();
	await dialog.getByLabel('Type sam@example.com to confirm').fill('sam@example.com');
	expect(await overflow()).toBeLessThanOrEqual(1);
	await accessible('admin-delete-confirm');
	await dialog.getByRole('button', { name: 'Delete account' }).click();
	await expect.poll(() => scheduled).toHaveLength(1);
	expect(scheduled[0]?.url).toContain('/admin/users/user-sam/deletion');
	expect(scheduled[0]?.body).toEqual({ confirm: 'sam@example.com' });
});
