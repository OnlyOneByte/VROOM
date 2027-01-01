import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';

const EDIT_URL = '/expenses/expense-maint/edit?returnTo=/expenses';
const SETTINGS_FAILED = "Couldn't load your settings";
const SERVER_FAILED = 'Something went wrong on our side. Try again in a moment.';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function failSettingsUntilRecovered(page: Page) {
	const server = { recovered: false, puts: 0 };
	await page.route(
		url => url.pathname === '/api/v1/settings',
		route => {
			if (route.request().method() !== 'GET' || server.recovered) return route.fallback();
			return route.fulfill({
				status: 500,
				json: { success: false, message: 'Database unavailable' }
			});
		}
	);
	await page.route(
		url => url.pathname === '/api/v1/expenses/expense-maint',
		route => {
			if (route.request().method() === 'PUT') server.puts += 1;
			return route.fallback();
		}
	);
	return server;
}

test.describe('The expense form when the settings read fails', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`shows a load error with no save, and Retry opens the form at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await mockApi(page);
				const server = await failSettingsUntilRecovered(page);

				await page.setViewportSize({ width, height: 800 });
				await page.goto(EDIT_URL);
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);

				const card = page.getByTestId('settings-load-error');
				await expect(card).toBeVisible();
				await expect(card).toContainText(SETTINGS_FAILED);
				await expect(card).toContainText(SERVER_FAILED);
				await expect(page.getByLabel('Amount *')).toHaveCount(0);
				await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
				const overflow = await page.evaluate(
					() => document.documentElement.scrollWidth > document.documentElement.clientWidth
				);
				expect(overflow).toBe(false);
				await capture(page, testInfo, `settings-error-${width}-${theme}`);

				server.recovered = true;
				await card.getByRole('button', { name: /Retry/ }).click();
				await expect(card).toHaveCount(0);
				await expect(page.getByLabel('Amount *')).toBeVisible();
				await expect(page.getByRole('button', { name: 'Save changes' })).toBeVisible();
				expect(server.puts).toBe(0);
				await capture(page, testInfo, `settings-recovered-${width}-${theme}`);
			});
		}
	}
});
