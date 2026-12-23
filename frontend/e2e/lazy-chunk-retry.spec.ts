import { test, expect } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';

const isNotesChunk = (url: URL) =>
	/\/ExpenseNotesFields[^/]*$/.test(url.pathname) &&
	!url.pathname.endsWith('.css') &&
	!url.searchParams.has('svelte');

const VIEWPORTS = [
	{ width: 375, height: 812 },
	{ width: 1280, height: 800 }
];
const THEMES = ['light', 'dark'] as const;

test.describe('Retry on a lazy section gets past the browser keeping the failed chunk', () => {
	test.use({ serviceWorkers: 'block' });

	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			test(`the notes fields load on Retry after one aborted fetch, ${viewport.width}px ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.setViewportSize(viewport);
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await mockApi(page);
				let abortedOnce = false;
				const fetched: string[] = [];
				await page.route(isNotesChunk, route => {
					fetched.push(route.request().url());
					if (abortedOnce) return route.fallback();
					abortedOnce = true;
					return route.abort('internetdisconnected');
				});

				await page.goto('/expenses/new');
				await page.getByRole('button', { name: /More details/ }).click();

				const failed = page.getByTestId('notes-fields-load-error');
				await expect(failed.getByRole('alert')).toContainText("Couldn't load notes and tags");
				await expect(page.locator('#description')).toHaveCount(0);
				await testInfo.attach(`notes-load-failed-${viewport.width}-${theme}`, {
					body: await page.screenshot(),
					contentType: 'image/png'
				});

				await failed.getByRole('button', { name: 'Retry' }).click();

				await expect(page.locator('#description')).toBeVisible();
				await expect(failed).toHaveCount(0);
				expect(fetched).toContainEqual(expect.stringMatching(/[?&]retry=\d+$/));
				await testInfo.attach(`notes-loaded-after-retry-${viewport.width}-${theme}`, {
					body: await page.screenshot(),
					contentType: 'image/png'
				});
			});
		}
	}
});
