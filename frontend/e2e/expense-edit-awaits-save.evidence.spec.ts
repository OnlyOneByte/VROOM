import { expect, test, type Page, type Route, type TestInfo } from '@playwright/test';
import {
	addSessionCookie,
	BACKEND_EXPENSES,
	fulfillData,
	mockApi,
	SETTINGS
} from './support/mock-api';

const EXPENSE_PATH = '/api/v1/expenses/expense-maint';
const EDIT_URL = '/expenses/expense-maint/edit?returnTo=/expenses';
const ON_FORM = /\/expenses\/expense-maint\/edit/;
const NOT_SAVED = "Your changes to the expense weren't saved";

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

function toast(page: Page, text: string | RegExp) {
	return page.locator('[data-sonner-toast]').filter({ hasText: text });
}

async function answerPut(page: Page, answer: (route: Route) => Promise<void>) {
	await page.route(
		url => url.pathname === EXPENSE_PATH,
		route => (route.request().method() === 'PUT' ? answer(route) : route.fallback())
	);
}

async function holdPut(page: Page) {
	let release: () => void = () => undefined;
	const held = new Promise<void>(resolve => {
		release = resolve;
	});
	await answerPut(page, async route => {
		await held;
		await route.fallback();
	});
	return { release: () => release() };
}

async function holdLocation(page: Page) {
	await page.addInitScript(() => {
		type OnPosition = (position: GeolocationPosition) => void;
		const asked: OnPosition[] = [];
		Object.defineProperty(navigator, 'geolocation', {
			configurable: true,
			value: { getCurrentPosition: (ok: OnPosition) => asked.push(ok) }
		});
		Object.assign(window, {
			answerFix: () => {
				const position = {
					coords: { latitude: 45, longitude: -100, accuracy: 8 },
					timestamp: Date.now()
				} as GeolocationPosition;
				for (const ok of asked.splice(0)) ok(position);
			}
		});
	});
	await page.route(
		url => url.pathname === '/api/v1/settings',
		route => fulfillData(route, { ...SETTINGS, locationEnabled: true })
	);
	await page.route(
		url => url.pathname === EXPENSE_PATH,
		route =>
			route.request().method() === 'GET'
				? fulfillData(route, {
						...BACKEND_EXPENSES[1],
						canEdit: true,
						canDelete: true,
						canEditLocation: true
					})
				: route.fallback()
	);
}

async function editAmount(page: Page, theme: (typeof THEMES)[number]) {
	await page.goto(EDIT_URL);
	const root = page.locator('html');
	if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
	else await expect(root).not.toHaveClass(/\bdark\b/);
	const amount = page.getByLabel('Amount *');
	await expect(amount).toHaveValue('89.99');
	await amount.fill('120.00');
	await expect(amount).toHaveValue('120.00');
	await page.getByRole('button', { name: 'Save changes' }).click();
}

test.describe('Saving an expense edit waits for the server', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test.describe(`at ${width}px in ${theme}`, () => {
				test.beforeEach(async ({ page, context }) => {
					await page.emulateMedia({ colorScheme: theme });
					await context.addInitScript(
						mode => localStorage.setItem('vroom-theme-preference', mode),
						theme
					);
					await addSessionCookie(context);
					await mockApi(page);
					await page.setViewportSize({ width, height: 800 });
				});

				test('Save shows Saving until the PUT answers, then the list and the saved toast', async ({
					page
				}, testInfo) => {
					const put = await holdPut(page);

					await editAmount(page, theme);
					await expect(page.getByRole('button', { name: 'Saving...' })).toBeDisabled();
					await expect(page).toHaveURL(ON_FORM);
					await expect(page.getByLabel('Amount *')).toBeDisabled();
					await capture(page, testInfo, `saving-${width}-${theme}`);

					put.release();
					await expect(toast(page, /Saved \$120\.00/)).toBeVisible();
					await expect(page).toHaveURL(/\/expenses$/);
					await capture(page, testInfo, `saved-${width}-${theme}`);
				});

				test('Save waits while a location is being found, then sends the pin', async ({
					page
				}, testInfo) => {
					await holdLocation(page);
					await page.goto(EDIT_URL);
					await expect(page.getByLabel('Amount *')).toHaveValue('89.99');
					await page.getByRole('button', { name: 'Add location' }).click();
					const save = page.getByRole('button', { name: 'Save changes' });
					await expect(save).toBeDisabled();
					await capture(page, testInfo, `locating-${width}-${theme}`);

					await page.evaluate(() => (window as unknown as { answerFix: () => void }).answerFix());
					await expect(page.getByText('Pinned location')).toBeVisible();
					await expect(save).toBeEnabled();
					const sent = page.waitForRequest(
						request =>
							new URL(request.url()).pathname === EXPENSE_PATH && request.method() === 'PUT'
					);
					await save.click();
					expect((await sent).postDataJSON()).toMatchObject({ latE6: 45_000_000 });
					await expect(toast(page, /Saved \$/)).toBeVisible();
					await expect(page).toHaveURL(/\/expenses$/);
					await capture(page, testInfo, `located-then-saved-${width}-${theme}`);
				});

				test('a server error keeps the form open with the reason', async ({ page }, testInfo) => {
					await answerPut(page, route =>
						route.fulfill({
							status: 500,
							json: { success: false, message: 'Database unavailable' }
						})
					);

					await editAmount(page, theme);
					await expect(toast(page, NOT_SAVED)).toBeVisible();
					await expect(page.getByTestId('submit-error')).toBeVisible();
					await expect(page).toHaveURL(ON_FORM);
					await expect(page.getByLabel('Amount *')).toHaveValue('120.00');
					await expect(page.getByRole('button', { name: 'Save changes' })).toBeEnabled();
					await capture(page, testInfo, `server-error-${width}-${theme}`);
				});

				test('a network failure keeps the form open with the reason', async ({
					page
				}, testInfo) => {
					await answerPut(page, route => route.abort('internetdisconnected'));

					await editAmount(page, theme);
					await expect(toast(page, NOT_SAVED)).toBeVisible();
					await expect(page.getByTestId('submit-error')).toBeVisible();
					await expect(page).toHaveURL(ON_FORM);
					await expect(page.getByLabel('Amount *')).toHaveValue('120.00');
					await expect(page.getByRole('button', { name: 'Save changes' })).toBeEnabled();
					await capture(page, testInfo, `network-error-${width}-${theme}`);
				});

				test('a save that answers after the user left for a new expense leaves that form alone', async ({
					page
				}, testInfo) => {
					const put = await holdPut(page);

					await editAmount(page, theme);
					await expect(page.getByRole('button', { name: 'Saving...' })).toBeDisabled();
					await page.getByRole('link', { name: 'VROOM home' }).click();
					await expect(page).toHaveURL(/\/dashboard/);
					await page
						.getByRole('link', { name: 'Add expense' })
						.filter({ visible: true })
						.first()
						.click();
					await expect(page).toHaveURL(/\/expenses\/new/);
					const amount = page.getByLabel('Amount *');
					await amount.fill('42.00');
					await expect(amount).toHaveValue('42.00');

					const answered = page.waitForResponse(
						response =>
							new URL(response.url()).pathname === EXPENSE_PATH &&
							response.request().method() === 'PUT'
					);
					put.release();
					await answered;

					await expect(page).toHaveURL(/\/expenses\/new/);
					await expect(amount).toHaveValue('42.00');
					await expect(toast(page, /Saved \$/)).toHaveCount(0);
					await capture(page, testInfo, `left-before-answer-${width}-${theme}`);
				});
			});
		}
	}
});
