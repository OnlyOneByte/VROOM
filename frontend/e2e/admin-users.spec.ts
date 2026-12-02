import { expect, test } from '@playwright/test';
import { scanA11y } from './support/axe';
import { addSessionCookie, fulfillData, mockApi, mockServerAdmin } from './support/mock-api';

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
