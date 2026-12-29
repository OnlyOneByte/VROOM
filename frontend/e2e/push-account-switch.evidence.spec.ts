import { expect, test, type Page, type TestInfo } from '@playwright/test';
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

async function mockSignedInAccount(page: Page) {
	const session = { account: E2E_USER as User };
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
		route =>
			route.request().method() === 'POST'
				? fulfillData(route, { id: 'push-sub-1' })
				: fulfillData(route, { removed: true })
	);
	return session;
}

async function openConnections(page: Page) {
	await page.goto('/settings/connections');
	await expect(
		page.getByRole('heading', { name: 'Connections', exact: true }).first()
	).toBeVisible();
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
});
