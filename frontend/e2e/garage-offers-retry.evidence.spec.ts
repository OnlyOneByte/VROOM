import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const OFFERS_FAILED = "Couldn't load ownership offers";
const TRY_AGAIN = 'Check your connection and try again.';
const RELOAD = 'Still not loading. Reload the page to get the latest version.';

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

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

test.describe('The Garage offers panel retries on its own', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`Retry reloads only the offers panel at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				let chunkRequests = 0;
				let garageRequests = 0;
				let releaseBusy: () => void = () => {};
				const busyHeld = new Promise<void>(resolve => (releaseBusy = resolve));

				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await mockApi(page);
				await page.route('**/api/v1/transfers', route => fulfillData(route, OVERVIEW));
				await page.route(
					url => url.pathname === '/api/v1/vehicles',
					route => {
						garageRequests += 1;
						return route.fallback();
					}
				);
				await page.route(isOffersChunk, async route => {
					chunkRequests += 1;
					const attempt = chunkRequests;
					if (attempt === 2) await busyHeld;
					return attempt <= 3 ? route.abort() : route.fallback();
				});

				await page.setViewportSize({ width, height: 800 });
				await page.goto('/vehicles');
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);

				const garage = page.getByRole('list', { name: 'Your vehicles' });
				const errorCard = page
					.locator('[data-slot="load-error-card"]')
					.filter({ hasText: OFFERS_FAILED });
				const retry = errorCard.getByRole('button', { name: /Retry/ });
				const offer = page.getByTestId('transfer-incoming');

				await expect(garage).toBeVisible();
				await expect(errorCard).toBeVisible();
				await expect(errorCard).toContainText(TRY_AGAIN);
				await expect(offer).toHaveCount(0);
				expect(chunkRequests).toBe(1);
				const garageLoads = garageRequests;
				await capture(page, testInfo, `error-card-${width}-${theme}`);

				await retry.click();
				await expect.poll(() => chunkRequests).toBe(2);
				await expect(retry).toHaveAttribute('aria-disabled', 'true');
				await expect(retry).toHaveText('Retrying…');
				await expect(garage).toBeVisible();
				await capture(page, testInfo, `retrying-${width}-${theme}`);
				releaseBusy();

				await expect(retry).toHaveAttribute('aria-disabled', 'false');
				await expect(errorCard).toContainText(TRY_AGAIN);
				await retry.click();
				await expect.poll(() => chunkRequests).toBe(3);
				await expect(errorCard).toContainText(RELOAD);
				await expect(retry).toHaveAttribute('aria-disabled', 'false');
				await expect(garage).toBeVisible();
				await capture(page, testInfo, `reload-guidance-${width}-${theme}`);

				await retry.click();
				await expect(offer).toContainText('Sam wants to make you the owner of “2019 Honda Civic”');
				await expect(errorCard).toHaveCount(0);
				await expect(garage).toBeVisible();
				expect(chunkRequests).toBe(4);
				expect(garageRequests).toBe(garageLoads);
				await capture(page, testInfo, `recovered-${width}-${theme}`);
			});
		}
	}
});
