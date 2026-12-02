import { expect, test } from '@playwright/test';
import {
	addSessionCookie,
	BACKEND_EXPENSES,
	fulfillData,
	mockApi,
	VEHICLE_CAMRY
} from './support/mock-api';
import { clippedPlaceholders, smallTapTargets } from './support/tap-targets';

const TAGGED = BACKEND_EXPENSES.map(e => ({ ...e, tags: ['commute', 'costco'] }));
const MANY = Array.from({ length: 50 }, (_, i) => ({
	...BACKEND_EXPENSES[1],
	id: `expense-bulk-${i}`,
	date: `2024-02-${String((i % 28) + 1).padStart(2, '0')}T12:00:00.000Z`
}));
const TRIP = {
	id: 'trip-1',
	vehicleId: VEHICLE_CAMRY.id,
	startOdometer: 45000,
	endOdometer: 45042,
	purpose: 'business',
	tripDate: '2024-03-12T12:00:00.000Z',
	startLocation: 'Home',
	endLocation: 'Office',
	createdAt: '2024-03-12T12:00:00.000Z',
	updatedAt: '2024-03-12T12:00:00.000Z'
};

const PAGES = [
	'/dashboard',
	'/vehicles',
	'/vehicles/vehicle-camry',
	'/vehicles/vehicle-camry?tab=expenses',
	'/vehicles/vehicle-camry?tab=finance',
	'/vehicles/vehicle-camry?tab=insurance',
	'/vehicles/vehicle-camry?tab=trips',
	'/expenses',
	'/expenses/new',
	'/expenses/new?category=fuel',
	'/expenses/expense-maint/edit',
	'/expenses/expense-fuel/edit',
	'/insurance',
	'/insurance/new',
	'/trips',
	'/reminders',
	'/analytics',
	'/settings'
];

const SHOWS: Record<string, { role: 'button' | 'link'; name: RegExp }> = {
	'/dashboard': { role: 'link', name: /^All vehicles$/ },
	'/vehicles/vehicle-camry?tab=expenses': { role: 'button', name: /Export CSV/ },
	'/vehicles/vehicle-camry?tab=trips': { role: 'link', name: /^All trips$/ },
	'/expenses': { role: 'button', name: /next/i },
	'/expenses/expense-maint/edit': { role: 'button', name: /Remove commute/ }
};

test.describe('tap targets on a 375px touch screen', () => {
	test.use({
		serviceWorkers: 'block',
		viewport: { width: 375, height: 812 },
		isMobile: true,
		hasTouch: true
	});

	for (const path of PAGES) {
		test(`${path} has no control under 40×40px`, async ({ page, context }) => {
			await addSessionCookie(context);
			await mockApi(page, { expenses: [...TAGGED, ...MANY] });
			await page.route('**/api/v1/trips?*', route =>
				route.fulfill({
					json: {
						success: true,
						data: [TRIP],
						pagination: { totalCount: 1, limit: 50, offset: 0, hasMore: false }
					}
				})
			);
			await page.route('**/api/v1/expenses?*', route =>
				route.fulfill({
					json: {
						success: true,
						data: [...TAGGED, ...MANY].slice(0, 50),
						pagination: { totalCount: 120, limit: 50, offset: 0, hasMore: true }
					}
				})
			);
			await page.route('**/api/v1/vehicles/*/stats?*', route => fulfillData(route, {}));
			await page.goto(path);
			await expect(page.locator('main')).toBeVisible();
			await page.waitForLoadState('networkidle');
			const shown = SHOWS[path];
			if (shown) await expect(page.getByRole(shown.role, { name: shown.name })).toBeVisible();

			expect(await smallTapTargets(page)).toEqual([]);
			expect(await clippedPlaceholders(page), 'every input hint fits its field').toEqual([]);
		});
	}
});
