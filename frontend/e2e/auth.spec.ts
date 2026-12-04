import { test, expect, type Page } from '@playwright/test';
import { E2E_USER, addSessionCookie, mockApi } from './support/mock-api';

async function openMore(page: Page) {
	await page.getByRole('button', { name: 'More' }).click();
	await expect(page.getByRole('dialog', { name: 'More' })).toBeVisible();
}

test.describe('Signed out', () => {
	test.beforeEach(async ({ page }) => {
		await mockApi(page, { authenticated: false });
	});

	test('landing page offers sign-in', async ({ page }) => {
		await page.goto('/');

		await expect(page).toHaveURL(/\/$/);
		await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/auth');
	});

	test('Get started opens a sign-in page for someone with no account yet', async ({ page }) => {
		await page.goto('/');
		await page.getByRole('link', { name: 'Get started' }).click();

		await expect(page).toHaveURL(/\/auth\?start$/);
		await expect(page.getByRole('heading', { name: 'Let’s go' })).toBeVisible();
		await expect(page.getByText('Welcome back')).toHaveCount(0);
		await expect(page.getByRole('button', { name: /Continue with Google/i })).toBeEnabled();
	});

	test('sign-in page lists the providers the backend reports', async ({ page }) => {
		await page.goto('/auth');

		await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
		await expect(page.getByRole('button', { name: /Continue with Google/i })).toBeEnabled();
		await expect(page.getByRole('button', { name: /Continue with GitHub/i })).toBeEnabled();
	});

	test('sign-in page reports a provider-fetch failure instead of an empty card', async ({
		page
	}) => {
		await page.route('**/api/v1/auth/providers', route =>
			route.fulfill({
				status: 500,
				contentType: 'application/json',
				body: JSON.stringify({ success: false, error: { message: 'boom' } })
			})
		);

		await page.goto('/auth');

		await expect(page.getByText(/Couldn't load the sign-in options/i)).toBeVisible();
	});

	test('choosing a provider hands off to the backend OAuth start endpoint', async ({ page }) => {
		await page.route('**/api/v1/auth/login/google', route =>
			route.fulfill({ status: 200, contentType: 'text/html', body: '<html>provider</html>' })
		);

		await page.goto('/auth');
		await page.getByRole('button', { name: /Continue with Google/i }).click();

		await expect(page).toHaveURL(/\/api\/v1\/auth\/login\/google$/);
	});

	test('a protected route redirects to sign-in', async ({ page }) => {
		await page.goto('/dashboard');

		await expect(page).toHaveURL(/\/auth$/);
		await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
	});
});

test.describe('Signed in', () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test('the landing page bounces a signed-in visitor to the dashboard', async ({ page }) => {
		await page.goto('/');

		await expect(page).toHaveURL(/\/dashboard$/);
	});

	test('the old /profile link opens Settings › Account with the signed-in identity', async ({
		page
	}) => {
		await page.goto('/profile');

		await expect(page).toHaveURL(/\/settings\/account$/);
		await expect(page.getByRole('heading', { level: 1, name: 'Account' })).toBeVisible();
		await expect(page.getByText(E2E_USER.displayName).first()).toBeVisible();
		await expect(page.getByText(E2E_USER.email).first()).toBeVisible();
	});

	test('signing out calls the logout endpoint and returns to sign-in', async ({ page }) => {
		await page.goto('/dashboard');
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

		const logoutRequest = page.waitForRequest(
			request => request.url().includes('/api/v1/auth/logout') && request.method() === 'POST'
		);

		await openMore(page);
		await page.getByRole('button', { name: 'Sign out' }).click();

		await logoutRequest;
		await expect(page).toHaveURL(/\/auth$/);
	});
});
