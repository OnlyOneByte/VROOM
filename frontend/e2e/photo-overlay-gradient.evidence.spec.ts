import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import type { Photo } from '#lib/types/index.ts';
import { VEHICLE_CAMRY, addSessionCookie, fulfillPage, mockApi } from './support/mock-api';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;
const EXPENSE_ID = 'expense-maint';
const PAINTED_GRADIENT = /^linear-gradient\(.*\bto top\b/;

const LIGHT_PHOTO = [
	'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">',
	'<rect width="640" height="360" fill="#f4f1e8"/>',
	'<circle cx="320" cy="150" r="90" fill="#9fc5e8"/>',
	'<rect y="280" width="640" height="80" fill="#ffffff"/>',
	'</svg>'
].join('');

function photo(id: string, entityType: string, entityId: string, isCover: boolean): Photo {
	return {
		id,
		entityType,
		entityId,
		fileName: `${id}.jpg`,
		mimeType: 'image/jpeg',
		fileSize: 2048,
		isCover,
		sortOrder: 0,
		createdAt: '2024-03-10T12:00:00.000Z'
	};
}

const VEHICLE_PHOTOS = [
	photo('photo-front', 'vehicle', VEHICLE_CAMRY.id, false),
	photo('photo-side', 'vehicle', VEHICLE_CAMRY.id, true)
];
const RECEIPTS = [photo('receipt-oil', 'expense', EXPENSE_ID, false)];

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function mockPhotos(page: Page) {
	await page.route(
		url => url.pathname === `/api/v1/vehicles/${VEHICLE_CAMRY.id}/photos`,
		route => fulfillPage(route, VEHICLE_PHOTOS)
	);
	await page.route(
		url => url.pathname === `/api/v1/photos/expense/${EXPENSE_ID}`,
		route => fulfillPage(route, RECEIPTS)
	);
	await page.route(
		url => url.pathname.startsWith('/api/v1/') && url.pathname.endsWith('/thumbnail'),
		route => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: LIGHT_PHOTO })
	);
}

async function expectTheme(page: Page, theme: (typeof THEMES)[number]) {
	const root = page.locator('html');
	if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
	else await expect(root).not.toHaveClass(/\bdark\b/);
}

async function expectLoaded(image: Locator) {
	await expect(image).toBeVisible();
	await expect
		.poll(() => image.evaluate(img => (img as HTMLImageElement).naturalWidth))
		.toBeGreaterThan(0);
}

async function expectPaintedOverlay(overlay: Locator) {
	await expect(overlay).toHaveCSS('background-image', PAINTED_GRADIENT);
	await expect(overlay).toHaveCSS('opacity', '1');
}

test.describe('The photo controls sit on a painted gradient', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`the vehicle carousel and the expense receipts paint their overlay at ${width}px in ${theme}`, async ({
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
				await mockPhotos(page);
				await page.setViewportSize({ width, height: 900 });

				await page.goto(`/vehicles/${VEHICLE_CAMRY.id}`);
				await expectTheme(page, theme);
				await page.getByRole('button', { name: 'Details and photos' }).click();
				await expect(page.getByRole('heading', { name: 'Photos', exact: true })).toBeVisible();
				const carouselPhoto = page.getByRole('img', { name: 'photo-front.jpg', exact: true });
				await expectLoaded(carouselPhoto);
				const carouselDelete = page.getByRole('button', { name: 'Delete photo' }).first();
				await carouselPhoto.scrollIntoViewIfNeeded();
				if (width >= 1024) await carouselPhoto.hover();
				await expect(carouselDelete).toBeVisible();
				await expectPaintedOverlay(carouselDelete.locator('..'));
				await capture(page, testInfo, `vehicle-carousel-${width}-${theme}`);

				await page.goto(`/expenses/${EXPENSE_ID}/edit`);
				await expectTheme(page, theme);
				await expect(page.getByRole('heading', { name: 'Photos & receipts' })).toBeVisible();
				const receipt = page.getByRole('img', { name: 'receipt-oil.jpg', exact: true });
				await expectLoaded(receipt);
				const receiptDelete = page.getByRole('button', { name: 'Delete receipt-oil.jpg' });
				await receipt.scrollIntoViewIfNeeded();
				if (width >= 640) await receipt.hover();
				await expect(receiptDelete).toBeVisible();
				await expectPaintedOverlay(receiptDelete.locator('..'));
				await capture(page, testInfo, `expense-receipts-${width}-${theme}`);
			});
		}
	}
});
