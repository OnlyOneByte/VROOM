import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import {
	ADMIN_ACCOUNTS,
	E2E_USER,
	addSessionCookie,
	fulfillData,
	mockApi,
	mockServerAdmin
} from './support/mock-api';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

const NOW = new Date('2024-06-15T08:00:00+12:00');
const LAST_NIGHT = new Date('2024-06-14T23:30:00+12:00');
const THIS_MORNING = new Date('2024-06-15T07:55:00+12:00');
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

const CACHED_PATH = /^\/(expenses|vehicles|settings)(\/(count|summary|monthly-totals))?$/;

type Theme = 'light' | 'dark';

async function prepare(page: Page, context: BrowserContext, width: number, theme: Theme) {
	await page.emulateMedia({ colorScheme: theme });
	await context.addInitScript(mode => localStorage.setItem('vroom-theme-preference', mode), theme);
	await addSessionCookie(context);
	await page.setViewportSize({ width, height: 800 });
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function open(page: Page, path: string, theme: Theme) {
	await page.goto(path);
	const root = page.locator('html');
	if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
	else await expect(root).not.toHaveClass(/\bdark\b/);
}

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

test.describe('Relative dates count calendar days: late last night reads as yesterday at 08:00', () => {
	test.use({ serviceWorkers: 'block', timezoneId: 'Pacific/Auckland', locale: 'en-US' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`the sessions card at ${width}px in ${theme}`, async ({ page, context }, testInfo) => {
				await prepare(page, context, width, theme);
				await page.clock.setFixedTime(NOW);
				await mockApi(page);
				await page.route('**/api/v1/auth/sessions', route =>
					fulfillData(route, [
						{
							id: 'this-browser-handle-0000',
							current: true,
							createdAt: seconds(LAST_NIGHT),
							lastSeenAt: seconds(NOW),
							device: 'Chrome on Linux',
							network: '198.51.100.0/24',
							signInMethod: 'google',
							installedApp: false
						},
						{
							id: 'phone-handle-0000',
							current: false,
							createdAt: seconds(THIS_MORNING),
							lastSeenAt: seconds(THIS_MORNING),
							device: 'Safari on iOS',
							network: '203.0.113.0/24',
							signInMethod: 'github',
							installedApp: false
						}
					])
				);

				await open(page, '/settings/account', theme);
				const sessions = page.getByRole('list', { name: 'Sessions' });
				const here = sessions.getByRole('listitem').filter({ hasText: 'Chrome on Linux' });
				const phone = sessions.getByRole('listitem').filter({ hasText: 'Safari on iOS' });
				await expect(here).toContainText('Signed in yesterday with Google');
				await expect(phone).toContainText('Signed in today with GitHub');
				await sessions.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `sessions-signed-in-yesterday-${width}-${theme}`);
			});

			test(`the admin users page at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await prepare(page, context, width, theme);
				await page.clock.setFixedTime(NOW);
				await mockApi(page);
				await mockServerAdmin(page);
				const accounts = ADMIN_ACCOUNTS.map(account => {
					if (account.id === E2E_USER.id)
						return { ...account, lastSeenAt: THIS_MORNING.toISOString() };
					if (account.id === 'user-sam')
						return { ...account, lastSeenAt: LAST_NIGHT.toISOString() };
					if (account.id === 'pending-kim')
						return { ...account, createdAt: LAST_NIGHT.toISOString() };
					return account;
				});
				await page.route('**/api/v1/admin/users', route => fulfillData(route, accounts));

				await open(page, '/admin/users', theme);
				const rows = page.locator('[data-testid="users-table"] tr, [data-testid="users-list"] li');
				const row = (email: string) => rows.filter({ hasText: email });
				await expect(row('e2e@example.com')).toContainText('Today');
				await expect(row('sam@example.com')).toContainText('Yesterday');
				await expect(row('sam@example.com')).not.toContainText('Today');
				await expect(row('kim@example.com')).toContainText('Signed up yesterday');
				await capture(page, testInfo, `admin-users-yesterday-${width}-${theme}`);
			});

			test(`the cached-data notice at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await prepare(page, context, width, theme);
				const requested = new Set<string>();
				page.on('request', request => {
					const url = new URL(request.url());
					const at = url.pathname.indexOf('/api/v1/');
					if (at < 0 || request.method() !== 'GET') return;
					const path = url.pathname.slice(at + '/api/v1'.length);
					if (CACHED_PATH.test(path)) requested.add(`${path}${url.search}`);
				});
				await page.clock.setFixedTime(LAST_NIGHT);
				await mockApi(page);

				await open(page, '/expenses', theme);
				await expect(page.getByRole('heading', { name: 'Expenses', exact: true })).toBeVisible();
				await expect(page.getByTestId('expense-row').first()).toBeVisible();
				await expect(page.getByTestId('cached-data-notice')).toHaveCount(0);
				await expect
					.poll(async () => {
						const saved = new Set(await savedReads(page));
						return requested.size > 0 && [...requested].every(url => saved.has(url));
					})
					.toBe(true);

				await page.clock.setFixedTime(NOW);
				await page.route('**/api/v1/**', route => route.abort('internetdisconnected'));
				await page.reload();

				const notice = page.getByTestId('cached-data-notice');
				await expect(notice).toContainText("Couldn't reach VROOM");
				await expect(notice).toContainText(/saved yesterday at 11:30\sPM\./);
				await expect(page.getByTestId('expense-row').first()).toBeVisible();
				await capture(page, testInfo, `cached-notice-yesterday-${width}-${theme}`);
			});
		}
	}
});
