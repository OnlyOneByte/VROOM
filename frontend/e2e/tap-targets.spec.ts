import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
	addSessionCookie,
	BACKEND_EXPENSES,
	fulfillData,
	BACKEND_ERROR_CODES,
	fulfillError,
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

type Shown = { role: 'button' | 'link'; name: RegExp };

const SHOWS: Record<string, Shown> = {
	'/dashboard': { role: 'link', name: /^All vehicles$/ },
	'/vehicles/vehicle-camry?tab=expenses': { role: 'button', name: /Export CSV/ },
	'/vehicles/vehicle-camry?tab=trips': { role: 'link', name: /^All trips$/ },
	'/expenses': { role: 'button', name: /next/i },
	'/expenses/expense-maint/edit': { role: 'button', name: /Remove commute/ }
};

function page(rows: unknown[], totalCount = rows.length) {
	return {
		json: {
			success: true,
			data: rows,
			pagination: { totalCount, limit: 50, offset: 0, hasMore: totalCount > rows.length }
		}
	};
}

async function scan(
	browserPage: Page,
	context: BrowserContext,
	path: string,
	{ trips = [TRIP], shown, toast = false }: { trips?: unknown[]; shown?: Shown; toast?: boolean }
) {
	await addSessionCookie(context);
	await mockApi(browserPage, { expenses: [...TAGGED, ...MANY] });
	await browserPage.route('**/api/v1/trips?*', route => route.fulfill(page(trips)));
	await browserPage.route('**/api/v1/expenses?*', route =>
		route.fulfill(page([...TAGGED, ...MANY].slice(0, 50), 120))
	);
	await browserPage.route('**/api/v1/vehicles/*/stats?*', route => fulfillData(route, {}));
	if (toast) {
		await browserPage.route('**/api/v1/vehicles/*/photos*', route =>
			fulfillError(route, 500, BACKEND_ERROR_CODES.internal, 'Photos are unavailable')
		);
	}
	await browserPage.goto(path);
	await expect(browserPage.locator('main')).toBeVisible();
	await browserPage.waitForLoadState('networkidle');
	if (shown) await expect(browserPage.getByRole(shown.role, { name: shown.name })).toBeVisible();
	if (toast) {
		const raised = browserPage.locator('[data-sonner-toast]', { hasText: "Couldn't load photos" });
		await expect(raised.locator('[data-close-button]')).toBeVisible();
	}

	expect(await smallTapTargets(browserPage)).toEqual([]);
	expect(await clippedPlaceholders(browserPage), 'every input hint fits its field').toEqual([]);
}

test.describe('tap targets on a 375px touch screen', () => {
	test.use({
		serviceWorkers: 'block',
		viewport: { width: 375, height: 812 },
		isMobile: true,
		hasTouch: true
	});

	for (const path of PAGES) {
		test(`${path} has no control under 40×40px`, async ({ page: browserPage, context }) => {
			await scan(browserPage, context, path, {
				shown: SHOWS[path],
				toast: path === '/vehicles/vehicle-camry'
			});
		});
	}

	test('an empty car Trips tab has no control under 40×40px', async ({
		page: browserPage,
		context
	}) => {
		await scan(browserPage, context, '/vehicles/vehicle-camry?tab=trips', {
			trips: [],
			shown: { role: 'link', name: /^Go to Trips$/ }
		});
	});
});
