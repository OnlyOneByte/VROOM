import { test, expect } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const OFFERS_FAILED = "Couldn't load ownership offers";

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

test.describe('Retry on a lazy panel gets past the browser keeping the failed chunk', () => {
	test.use({ serviceWorkers: 'block' });

	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			test(`the offers panel loads on Retry after one aborted fetch, ${viewport.width}px ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.setViewportSize(viewport);
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await mockApi(page);
				await page.route('**/api/v1/transfers', route => fulfillData(route, OVERVIEW));
				const fetched: string[] = [];
				await page.route(isOffersChunk, route => {
					fetched.push(route.request().url());
					return fetched.length === 1 ? route.abort('internetdisconnected') : route.fallback();
				});

				await page.goto('/vehicles');
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);

				const errorCard = page
					.locator('[data-slot="load-error-card"]')
					.filter({ hasText: OFFERS_FAILED });
				const offer = page.getByTestId('transfer-incoming');

				await expect(errorCard.getByRole('alert')).toContainText(OFFERS_FAILED);
				await expect(offer).toHaveCount(0);
				expect(fetched).toHaveLength(1);
				await testInfo.attach(`offers-load-failed-${viewport.width}-${theme}`, {
					body: await page.screenshot(),
					contentType: 'image/png'
				});

				await errorCard.getByRole('button', { name: /Retry/ }).click();

				await expect(offer).toContainText('Sam wants to make you the owner of “2019 Honda Civic”');
				await expect(errorCard).toHaveCount(0);
				expect(fetched).toHaveLength(2);
				expect(new URL(fetched[1] ?? '').searchParams.get('retry')).toMatch(/^\d+$/);
				await testInfo.attach(`offers-loaded-after-retry-${viewport.width}-${theme}`, {
					body: await page.screenshot(),
					contentType: 'image/png'
				});
			});
		}
	}
});
