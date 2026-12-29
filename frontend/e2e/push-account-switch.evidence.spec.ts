import {
	expect,
	test,
	type BrowserContext,
	type Page,
	type Route,
	type TestInfo
} from '@playwright/test';
import type { User } from '#lib/types/index.ts';
import { AUTH_ME, E2E_USER, addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

const DEVICE_PUSH_KEY = 'e2e-device-push-endpoint';
const PREVIOUS_ACCOUNT_ENDPOINT = 'https://push.example/previous-account';
const PUSH_OWNER_KEY = 'vroom_push_owner';
const NEXT_ACCOUNT_ENDPOINT = 'https://push.example/next-account';

const NEXT_ACCOUNT = {
	...E2E_USER,
	id: 'e2e-user-2',
	email: 'next-driver@example.com',
	displayName: 'Next Driver'
} satisfies User;

function stubBrowserPush({ key, nextEndpoint }: { key: string; nextEndpoint: string }) {
	const subscription = (endpoint: string) => ({
		endpoint,
		expirationTime: null,
		getKey: () => null,
		toJSON: () => ({ endpoint, keys: { p256dh: 'p256dh', auth: 'auth' } }),
		unsubscribe: () => {
			localStorage.removeItem(key);
			return Promise.resolve(true);
		}
	});
	const registration = {
		pushManager: {
			getSubscription: () => {
				const endpoint = localStorage.getItem(key);
				return Promise.resolve(endpoint ? subscription(endpoint) : null);
			},
			subscribe: () => {
				localStorage.setItem(key, nextEndpoint);
				return Promise.resolve(subscription(nextEndpoint));
			}
		}
	};
	Object.defineProperty(navigator.serviceWorker, 'getRegistration', {
		configurable: true,
		value: () => Promise.resolve(registration)
	});
	Object.defineProperty(navigator.serviceWorker, 'ready', {
		configurable: true,
		value: Promise.resolve(registration)
	});
	Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'granted' });
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

interface MockSession {
	account: User;
	holdRegistration: boolean;
	heldRegistrations: Route[];
}

async function mockSignedInAccount(
	page: Page,
	session: MockSession = { account: E2E_USER, holdRegistration: false, heldRegistrations: [] }
) {
	await page.route(
		url => url.pathname === '/api/v1/auth/me',
		route => {
			if (route.request().method() !== 'GET') return route.fallback();
			return fulfillData(route, { ...AUTH_ME, user: session.account });
		}
	);
	await page.route(
		url => url.pathname === '/api/v1/push/vapid-public-key',
		route => fulfillData(route, { enabled: true, publicKey: 'AAAA' })
	);
	await page.route(
		url => url.pathname === '/api/v1/push/subscribe',
		route => {
			if (route.request().method() !== 'POST') return fulfillData(route, { removed: true });
			if (!session.holdRegistration) return fulfillData(route, { id: 'push-sub-1' });
			session.heldRegistrations.push(route);
			return Promise.resolve();
		}
	);
	return session;
}

async function openConnections(page: Page) {
	await page.goto('/settings/connections');
	await expect(
		page.getByRole('heading', { name: 'Connections', exact: true }).first()
	).toBeVisible();
}

async function prepareBrowser(context: BrowserContext, page: Page, theme: (typeof THEMES)[number]) {
	await page.emulateMedia({ colorScheme: theme });
	await context.addInitScript(mode => localStorage.setItem('vroom-theme-preference', mode), theme);
	await context.addInitScript(() => localStorage.setItem('vroom.push.disclosed', '1'));
	await context.addInitScript(stubBrowserPush, {
		key: DEVICE_PUSH_KEY,
		nextEndpoint: NEXT_ACCOUNT_ENDPOINT
	});
	await addSessionCookie(context);
}

function devicePushEndpoint(page: Page) {
	return page.evaluate(key => localStorage.getItem(key), DEVICE_PUSH_KEY);
}

function pushOwner(page: Page) {
	return page.evaluate(key => localStorage.getItem(key), PUSH_OWNER_KEY);
}

function enableFailedToast(page: Page) {
	return page.locator('[data-sonner-toast]', { hasText: "Couldn't turn on push notifications" });
}

test.describe('Reminder notifications when another account signs in on the same browser', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`the next account starts with push off until it turns it on at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await context.addInitScript(() => localStorage.setItem('vroom.push.disclosed', '1'));
				await context.addInitScript(stubBrowserPush, {
					key: DEVICE_PUSH_KEY,
					nextEndpoint: NEXT_ACCOUNT_ENDPOINT
				});
				await addSessionCookie(context);
				await mockApi(page);
				const session = await mockSignedInAccount(page);
				await page.setViewportSize({ width, height: 800 });

				await openConnections(page);
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);
				await page.evaluate(
					([key, endpoint, ownerKey, owner]) => {
						localStorage.setItem(key, endpoint);
						localStorage.setItem(ownerKey, owner);
					},
					[DEVICE_PUSH_KEY, PREVIOUS_ACCOUNT_ENDPOINT, PUSH_OWNER_KEY, E2E_USER.id] as const
				);

				await openConnections(page);
				const toggle = page.getByTestId('push-toggle');
				const status = page.getByTestId('push-status');
				await expect(toggle).toHaveAttribute('aria-checked', 'true');
				await expect(status).toHaveText(/^On/);
				await capture(page, testInfo, `previous-account-push-on-${width}-${theme}`);

				session.account = NEXT_ACCOUNT;
				await openConnections(page);
				await expect(toggle).toHaveAttribute('aria-checked', 'false');
				await expect(status).toHaveText(/^Off/);
				await expect
					.poll(() => page.evaluate(key => localStorage.getItem(key), DEVICE_PUSH_KEY))
					.toBeNull();
				await capture(page, testInfo, `next-account-push-off-${width}-${theme}`);

				await openConnections(page);
				await expect(toggle).toHaveAttribute('aria-checked', 'false');
				await capture(page, testInfo, `next-account-push-still-off-after-reload-${width}-${theme}`);

				await toggle.click();
				await expect(toggle).toHaveAttribute('aria-checked', 'true');
				await expect(status).toHaveText(/^On/);
				await capture(page, testInfo, `next-account-turned-push-on-${width}-${theme}`);

				await openConnections(page);
				await expect(toggle).toHaveAttribute('aria-checked', 'true');
				await expect
					.poll(() => page.evaluate(key => localStorage.getItem(key), DEVICE_PUSH_KEY))
					.toBe(NEXT_ACCOUNT_ENDPOINT);
				await capture(page, testInfo, `next-account-push-on-after-reload-${width}-${theme}`);
			});
		}
	}

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`an enable still waiting on the server ends Off when another tab signs the next account in at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await prepareBrowser(context, page, theme);
				const session: MockSession = {
					account: E2E_USER,
					holdRegistration: true,
					heldRegistrations: []
				};
				await mockApi(page);
				await mockSignedInAccount(page, session);
				await page.setViewportSize({ width, height: 800 });
				await openConnections(page);
				const toggle = page.getByTestId('push-toggle');
				const status = page.getByTestId('push-status');
				await expect(toggle).toHaveAttribute('aria-checked', 'false');

				await toggle.click();
				await expect.poll(() => session.heldRegistrations.length).toBe(1);
				await expect.poll(() => devicePushEndpoint(page)).toBe(NEXT_ACCOUNT_ENDPOINT);
				await capture(
					page,
					testInfo,
					`previous-account-enable-waiting-on-server-${width}-${theme}`
				);

				session.account = NEXT_ACCOUNT;
				const nextTab = await context.newPage();
				await nextTab.emulateMedia({ colorScheme: theme });
				await nextTab.setViewportSize({ width, height: 800 });
				await mockApi(nextTab);
				await mockSignedInAccount(nextTab, session);
				await openConnections(nextTab);

				await expect(enableFailedToast(page)).toBeVisible();
				await expect(status).toHaveText(/^Off/);
				await expect.poll(() => devicePushEndpoint(page)).toBeNull();
				await expect.poll(() => pushOwner(page)).toBeNull();
				await capture(page, testInfo, `previous-account-held-enable-ends-off-${width}-${theme}`);

				await openConnections(nextTab);
				await expect(nextTab.getByTestId('push-toggle')).toHaveAttribute('aria-checked', 'false');
				await expect(nextTab.getByTestId('push-status')).toHaveText(/^Off/);
				await capture(
					nextTab,
					testInfo,
					`next-account-push-off-after-held-enable-${width}-${theme}`
				);

				for (const held of session.heldRegistrations) await held.abort().catch(() => undefined);
			});

			test(`an enable whose session turns out to be another account ends Off with the failure notice at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await prepareBrowser(context, page, theme);
				await mockApi(page);
				const session = await mockSignedInAccount(page);
				await page.setViewportSize({ width, height: 800 });
				await openConnections(page);
				const toggle = page.getByTestId('push-toggle');
				const status = page.getByTestId('push-status');
				await expect(toggle).toHaveAttribute('aria-checked', 'false');

				session.account = NEXT_ACCOUNT;
				await toggle.click();

				await expect(enableFailedToast(page)).toBeVisible();
				await expect(status).toHaveText(/^Off/);
				await expect.poll(() => devicePushEndpoint(page)).toBeNull();
				await expect.poll(() => pushOwner(page)).toBeNull();
				await capture(page, testInfo, `mismatched-session-enable-ends-off-${width}-${theme}`);

				await openConnections(page);
				await expect(toggle).toHaveAttribute('aria-checked', 'false');
				await expect(status).toHaveText(/^Off/);
				await capture(page, testInfo, `mismatched-session-push-off-after-reload-${width}-${theme}`);
			});
		}
	}
});
