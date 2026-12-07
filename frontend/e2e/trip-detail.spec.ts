import { type Page, expect, test } from '@playwright/test';
import {
	BACKEND_EXPENSES,
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	fulfillPage,
	mockApi
} from './support/mock-api';

const TRIP = {
	id: 'trip-1',
	vehicleId: VEHICLE_CAMRY.id,
	startOdometer: 45_000,
	endOdometer: 45_042,
	purpose: 'business',
	tripDate: '2024-03-15T13:30:00.000Z',
	startLocation: 'Depot',
	endLocation: 'Client site',
	note: null,
	startLatE6: 45_000_000,
	startLngE6: -100_000_000,
	endLatE6: 45_300_000,
	endLngE6: -99_700_000,
	gpsDistanceM: 66_000,
	startedAt: '2024-03-15T12:00:00.000Z',
	endedAt: '2024-03-15T13:30:00.000Z',
	canEdit: true,
	canDelete: true,
	createdAt: '2024-03-15T13:30:00.000Z',
	updatedAt: '2024-03-15T13:30:00.000Z'
};

const point = (id: string, minute: number, lat: number, lng: number, extra = {}) => ({
	id,
	recordedAt: new Date(Date.parse(TRIP.startedAt) + minute * 60_000).toISOString(),
	latE6: lat,
	lngE6: lng,
	accuracyM: 10,
	locPrecision: 'exact',
	kind: 'auto',
	label: null,
	note: null,
	...extra
});

const POINTS = [
	point('c1', 15, 45_080_000, -99_950_000),
	point('c2', 30, 45_120_000, -99_880_000, {
		kind: 'manual',
		label: 'Fuel stop',
		note: 'Paid at pump'
	}),
	point('c3', 55, 45_200_000, -99_800_000, { kind: 'resume' }),
	point('c4', 90, 45_300_000, -99_700_000, { kind: 'end' })
];

async function mockTrip(page: Page, route: { points: unknown[]; hidden: boolean }) {
	await mockApi(page);
	const expenseQueries: URLSearchParams[] = [];
	await page.route(
		url => url.pathname === '/api/v1/trips',
		r => fulfillPage(r, [TRIP])
	);
	await page.route(
		url => url.pathname === `/api/v1/trips/${TRIP.id}/checkins`,
		r => fulfillData(r, route)
	);
	await page.route(
		url => url.pathname === '/api/v1/expenses',
		r => {
			expenseQueries.push(new URL(r.request().url()).searchParams);
			return fulfillPage(r, [BACKEND_EXPENSES[0]]);
		}
	);
	return expenseQueries;
}

test.describe('Trip detail', () => {
	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	test('shows the route sketch, each check-in and the expenses while the trip ran', async ({
		page
	}) => {
		const queries = await mockTrip(page, { points: POINTS, hidden: false });
		await page.goto('/trips');
		await page.getByRole('button', { name: 'Depot → Client site' }).click();

		const detail = page.getByTestId('trip-detail');
		await expect(detail.getByRole('img', { name: /4 check-ins, listed below/ })).toBeVisible();
		await expect(
			page.getByTestId('trip-route-sketch').locator('path[stroke-dasharray]')
		).toHaveCount(1);
		const items = page.getByTestId('trip-checkins').getByRole('listitem');
		await expect(items).toHaveCount(4);
		await expect(items.nth(1)).toContainText('Fuel stop');
		await expect(items.nth(1)).toContainText('Paid at pump');
		await expect(page.getByTestId('trip-expenses')).toContainText('Costco fill-up');
		expect(queries[0]?.get('startDate')).toMatch(/^2024-03-1[45]$/);
		expect(queries[0]?.get('endDate')).toBe(queries[0]?.get('startDate'));
		expect(queries[0]?.get('timeZone')).toBeTruthy();
		expect(queries[0]?.get('vehicleId')).toBe(VEHICLE_CAMRY.id);
	});

	test('without Show locations, says so and draws no route', async ({ page }) => {
		await mockTrip(page, { points: [], hidden: true });
		await page.goto('/trips');
		await page.getByRole('button', { name: 'Depot → Client site' }).click();

		await expect(page.getByTestId('trip-route-hidden')).toBeVisible();
		await expect(page.getByTestId('trip-route-sketch')).toHaveCount(0);
		await expect(page.getByTestId('trip-checkins')).toHaveCount(0);
	});
});
