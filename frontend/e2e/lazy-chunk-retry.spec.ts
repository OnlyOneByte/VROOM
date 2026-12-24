import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const OFFERS_FAILED = "Couldn't load ownership offers";
const TRY_AGAIN = 'Check your connection and try again.';
const RELOAD_HINT = 'Still not loading. Reload the page to get the latest version.';
const CONFIRM_TITLE = 'Reload the page?';
const CONFIRM_DESCRIPTION = 'Reloading the page discards any unsaved changes on it.';

const OVERVIEW = {
	offers: [
		{
			id: 'transfer-civic',
			vehicleId: 'vehicle-shared-civic',
			vehicleName: '2019 Honda Civic',
			direction: 'incoming',
			personName: 'Sam',
			expiresAt: '2099-01-08T12:00:00.000Z',
			createdAt: '2024-03-01T12:00:00.000Z',
			oldOwnerStays: true,
			copyRoles: true,
			reminders: 'copy',
			copyInsuranceCosts: false,
			copyPhotos: false
		}
	],
	photoCopies: [],
	rules: { photosNotCopied: 'keep', copiedOriginals: 'keep', pendingInvites: 'move' }
};

const isOffersChunk = (url: URL) =>
	/\/TransferNotices(\.svelte|[.-][\w-]+\.js)$/.test(url.pathname) && !url.searchParams.has('type');

const VIEWPORTS = [
	{ width: 375, height: 812 },
	{ width: 1280, height: 800 }
];
const THEMES = ['light', 'dark'] as const;

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

test.describe('A lazy panel that keeps failing offers to reload the page, after a confirmation', () => {
	test.use({ serviceWorkers: 'block' });

	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			test(`Reload page appears after Retry fails, asks first, and brings the offers back, ${viewport.width}px ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				let chunkBlocked = true;
				await page.setViewportSize(viewport);
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await mockApi(page);
				await page.route('**/api/v1/transfers', route => fulfillData(route, OVERVIEW));
				await page.route(isOffersChunk, route =>
					chunkBlocked ? route.abort('internetdisconnected') : route.fallback()
				);

				await page.goto('/vehicles');
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);

				const errorCard = page
					.locator('[data-slot="load-error-card"]')
					.filter({ hasText: OFFERS_FAILED });
				const retry = errorCard.getByRole('button', { name: 'Retry' });
				const reloadPage = errorCard.getByRole('button', { name: 'Reload page' });
				const offer = page.getByTestId('transfer-incoming');

				await expect(errorCard.getByRole('alert')).toContainText(TRY_AGAIN);
				await expect(reloadPage).toHaveCount(0);
				await expect(offer).toHaveCount(0);

				await expect(async () => {
					await retry.click();
					await expect(reloadPage).toBeVisible({ timeout: 2_000 });
				}).toPass();

				await expect(errorCard.getByRole('alert')).toContainText(RELOAD_HINT);
				await expect(reloadPage).toHaveAccessibleDescription(RELOAD_HINT);
				await expect(retry).toBeVisible();
				await expect(offer).toHaveCount(0);
				await capture(page, testInfo, `reload-action-${viewport.width}-${theme}`);

				let loads = 0;
				page.on('load', () => (loads += 1));
				const confirm = page.getByRole('alertdialog');

				await reloadPage.click();
				await expect(confirm).toBeVisible();
				await expect(confirm).toContainText(CONFIRM_TITLE);
				await expect(confirm).toContainText(CONFIRM_DESCRIPTION);
				await capture(page, testInfo, `reload-confirm-${viewport.width}-${theme}`);

				await confirm.getByRole('button', { name: 'Cancel' }).click();
				await expect(confirm).toHaveCount(0);
				await expect(errorCard.getByRole('alert')).toContainText(RELOAD_HINT);
				await expect(retry).toBeVisible();
				expect(loads).toBe(0);
				await capture(page, testInfo, `reload-cancelled-${viewport.width}-${theme}`);

				chunkBlocked = false;
				await reloadPage.click();
				await Promise.all([
					page.waitForEvent('load'),
					confirm.getByRole('button', { name: 'Reload page' }).click()
				]);

				await expect(offer).toContainText('Sam wants to make you the owner of “2019 Honda Civic”');
				await expect(errorCard).toHaveCount(0);
				await capture(page, testInfo, `recovered-after-reload-${viewport.width}-${theme}`);
			});
		}
	}
});
