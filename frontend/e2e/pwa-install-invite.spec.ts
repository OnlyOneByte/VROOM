import { test, expect, type Page } from '@playwright/test';
import { E2E_USER, addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const IPHONE_SAFARI =
	'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPHONE_CHROME =
	'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';

const invite = (page: Page) => page.getByRole('dialog', { name: 'Install VROOM' });

async function presetInvite(page: Page, record: Record<string, number>) {
	await page.addInitScript(value => {
		if (!sessionStorage.getItem('e2e-invite-preset')) {
			localStorage.setItem('vroom-pwa-invite', value);
			sessionStorage.setItem('e2e-invite-preset', '1');
		}
	}, JSON.stringify(record));
}

async function offerInstall(page: Page, outcome: 'accepted' | 'dismissed') {
	await page.evaluate(choice => {
		const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
			prompt: () => {
				Object.assign(window, { e2eInstallPrompted: true });
				return Promise.resolve();
			},
			userChoice: Promise.resolve({ outcome: choice, platform: 'web' })
		});
		window.dispatchEvent(event);
	}, outcome);
}

const stored = (page: Page) =>
	page.evaluate(() => JSON.parse(localStorage.getItem('vroom-pwa-invite') ?? '{}'));

test.describe('Install invite in a browser that can install', () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test('waits for real use before it asks', async ({ page }) => {
		await page.goto('/dashboard');
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
		await offerInstall(page, 'accepted');
		await expect.poll(async () => (await stored(page)).visits).toBe(1);
		await expect(invite(page)).toHaveCount(0);
	});

	test('after the second saved expense it offers the install and remembers the yes', async ({
		page
	}) => {
		await presetInvite(page, { saves: 2 });
		await page.goto('/dashboard');
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
		await offerInstall(page, 'accepted');

		await expect(invite(page)).toBeVisible();
		await expect(invite(page).getByRole('img')).toHaveCount(0);
		await expect(invite(page).locator('img')).toHaveAttribute('src', '/pwa-64x64.png');
		await invite(page).getByRole('button', { name: 'Install' }).click();
		await expect(invite(page)).toHaveCount(0);
		expect(await page.evaluate(() => 'e2eInstallPrompted' in window)).toBe(true);
		expect(await stored(page)).toMatchObject({ shown: 1, accepted: 1 });
	});

	test('saving the second expense brings it up on the list, not on the form', async ({ page }) => {
		await presetInvite(page, { saves: 1 });
		await page.goto('/expenses/new');
		await expect(page.getByLabel('Amount *')).toBeVisible();
		await offerInstall(page, 'dismissed');

		await page.getByRole('radio', { name: 'Maintenance' }).click();
		await page.getByLabel('Amount *').fill('25');
		await expect(invite(page)).toHaveCount(0);
		await page.getByRole('button', { name: 'Save expense' }).click();

		await expect(page).toHaveURL(/\/expenses$/);
		await expect(invite(page)).toHaveCount(0);
		await expect(invite(page)).toBeVisible({ timeout: 20_000 });
		expect((await stored(page)).saves).toBe(2);
	});

	test('a save that is undone does not count toward it', async ({ page }) => {
		await presetInvite(page, { saves: 1 });
		await page.goto('/expenses/new');
		await expect(page.getByLabel('Amount *')).toBeVisible();
		await offerInstall(page, 'dismissed');

		await page.getByRole('radio', { name: 'Maintenance' }).click();
		await page.getByLabel('Amount *').fill('25');
		await page.getByRole('button', { name: 'Save expense' }).click();
		await expect(page).toHaveURL(/\/expenses$/);
		await page.getByRole('button', { name: 'Undo' }).click();

		await expect.poll(async () => (await stored(page)).saves).toBe(1);
		await page.waitForTimeout(11_000);
		await expect(invite(page)).toHaveCount(0);
	});

	test('an account with nothing in it gets the getting-started steps, not the invite', async ({
		page
	}) => {
		await mockApi(page, { vehicles: [], expenses: [] });
		await presetInvite(page, { visits: 3 });
		await page.goto('/dashboard');
		await expect(page.getByRole('list', { name: 'Getting started' })).toBeVisible();
		await offerInstall(page, 'dismissed');
		await expect.poll(async () => (await stored(page)).visits).toBe(4);
		await page.waitForTimeout(1000);
		await expect(invite(page)).toHaveCount(0);
		expect((await stored(page)).ready).toBe(0);
	});

	test('declining the browser dialog counts as Not now', async ({ page }) => {
		await presetInvite(page, { saves: 2 });
		await page.goto('/dashboard');
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
		await offerInstall(page, 'dismissed');

		await invite(page).getByRole('button', { name: 'Install' }).click();
		await expect(invite(page)).toHaveCount(0);
		expect(await stored(page)).toMatchObject({ dismissed: 1, accepted: 0 });
	});

	test('never shows during setup, however much the app was used', async ({ page }) => {
		await page.route(
			url => url.pathname === '/api/v1/auth/me',
			route =>
				fulfillData(route, {
					user: E2E_USER,
					session: { id: 'e2e-session', expiresAt: '2099-01-01T00:00:00.000Z' },
					setupPending: true
				})
		);
		await presetInvite(page, { visits: 3, saves: 2 });
		await page.goto('/setup');
		await expect(page.getByRole('radio', { name: /Invite only/ })).toBeVisible();
		await offerInstall(page, 'dismissed');
		await page.waitForTimeout(1000);
		await expect(invite(page)).toHaveCount(0);
		expect(await stored(page)).toEqual({ visits: 3, saves: 2 });
	});

	test('Escape closes it and it stays closed after a reload', async ({ page }) => {
		await presetInvite(page, { visits: 3, ready: 1 });
		await page.goto('/dashboard');
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
		await offerInstall(page, 'dismissed');

		await invite(page).getByRole('button', { name: 'Not now' }).focus();
		await page.keyboard.press('Escape');
		await expect(invite(page)).toHaveCount(0);
		await expect(page.locator('#main')).toBeFocused();
		expect((await stored(page)).closes).toBe(1);

		await page.reload();
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
		await offerInstall(page, 'dismissed');
		await expect.poll(async () => (await stored(page)).shown).toBe(1);
		await expect(invite(page)).toHaveCount(0);
	});

	test('Not now snoozes it for thirty days', async ({ page }) => {
		await presetInvite(page, { saves: 2 });
		await page.goto('/dashboard');
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
		await offerInstall(page, 'dismissed');

		await invite(page).getByRole('button', { name: 'Not now' }).click();
		await expect(invite(page)).toHaveCount(0);
		const record = await stored(page);
		expect(record.dismissed).toBe(1);
		const days = (record.snoozedUntil - Date.now()) / 86_400_000;
		expect(days).toBeGreaterThan(29.9);
		expect(days).toBeLessThanOrEqual(30);
	});
});

test.describe('Install invite on an iPhone in Safari', () => {
	test.use({ userAgent: IPHONE_SAFARI, viewport: { width: 375, height: 667 } });

	test('shows the Share then Add to Home Screen steps', async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		await presetInvite(page, { visits: 3, ready: 1 });
		await page.goto('/dashboard');

		const steps = invite(page).getByTestId('pwa-invite-ios-steps');
		await expect(steps).toBeVisible();
		await expect(steps.getByRole('listitem')).toHaveText([/Share/, /Add to Home Screen/]);
		await expect(invite(page).getByRole('button', { name: 'Install' })).toHaveCount(0);
	});

	test('never shows once VROOM runs from the Home Screen', async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		await presetInvite(page, { visits: 3, ready: 1 });
		await page.addInitScript(() =>
			Object.defineProperty(navigator, 'standalone', { get: () => true })
		);
		await page.goto('/dashboard');
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
		await expect.poll(async () => (await stored(page)).visits).toBe(4);
		await expect(invite(page)).toHaveCount(0);
	});
});

test.describe('Install invite on an iPhone in another browser', () => {
	test.use({ userAgent: IPHONE_CHROME, viewport: { width: 375, height: 667 } });

	test('says Safari is needed', async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		await presetInvite(page, { visits: 3, ready: 1 });
		await page.goto('/dashboard');

		await expect(invite(page)).toContainText('Open VROOM in Safari');
		await expect(invite(page).getByTestId('pwa-invite-ios-steps')).toHaveCount(0);
	});
});

test.describe('Install app in the menu', () => {
	test.use({ viewport: { width: 1280, height: 800 } });

	test('without a browser prompt it opens the install steps in Settings', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.goto('/dashboard');
		await page.getByRole('button', { name: 'More' }).click();
		await page
			.getByRole('dialog', { name: 'More' })
			.getByRole('button', { name: 'Install app' })
			.click();

		await expect(page).toHaveURL(/\/settings\/connections#install$/);
		await expect(page.getByTestId('pwa-install')).toBeVisible();
		const more = page.getByRole('button', { name: 'More' });
		await more.click();
		const menu = page.getByRole('dialog', { name: 'More' });
		await expect(menu.locator('[aria-current="page"]')).toHaveText(['Settings']);
	});
});
