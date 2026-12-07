import { type Page, expect, test } from '@playwright/test';
import {
	SETTINGS,
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';

interface SentPoint {
	kind: string;
	latE6: number;
}

async function fakeGeolocation(page: Page) {
	await page.addInitScript(() => {
		type OnPosition = (position: GeolocationPosition) => void;
		const watchers = new Map<number, OnPosition>();
		let nextId = 1;
		const at = (latitude: number, longitude: number, accuracy: number) =>
			({
				coords: { latitude, longitude, accuracy },
				timestamp: Date.now()
			}) as GeolocationPosition;
		Object.defineProperty(navigator, 'geolocation', {
			configurable: true,
			value: {
				getCurrentPosition: (ok: OnPosition) => setTimeout(() => ok(at(45, -100, 8)), 0),
				watchPosition: (ok: OnPosition) => {
					const id = nextId++;
					watchers.set(id, ok);
					return id;
				},
				clearWatch: (id: number) => watchers.delete(id)
			}
		});
		const query = navigator.permissions.query.bind(navigator.permissions);
		navigator.permissions.query = (descriptor: Parameters<typeof query>[0]) =>
			descriptor.name === 'geolocation'
				? Promise.resolve({ state: 'granted' } as PermissionStatus)
				: query(descriptor);
		Object.assign(window, {
			sendFix: (latitude: number, accuracy: number) => {
				for (const ok of watchers.values()) ok(at(latitude, -100, accuracy));
				return watchers.size;
			}
		});
	});
}

async function mockTrips(page: Page, settings: Record<string, unknown>) {
	await mockApi(page);
	const sent: SentPoint[] = [];
	await page.route(
		url => url.pathname === '/api/v1/settings',
		route => fulfillData(route, { ...SETTINGS, ...settings })
	);
	await page.route(
		url => url.pathname === '/api/v1/trips/active',
		route => {
			if (route.request().method() !== 'POST') return fulfillData(route, []);
			const body = route.request().postDataJSON() as Record<string, unknown>;
			return fulfillData(route, { id: 'draft-1', note: null, canEnd: true, ...body }, 201);
		}
	);
	await page.route(
		url => url.pathname === '/api/v1/trips/active/draft-1/checkins',
		route => {
			const { points } = route.request().postDataJSON() as { points: SentPoint[] };
			sent.push(...points);
			return fulfillData(route, { saved: points.length });
		}
	);
	return sent;
}

const sendFix = (page: Page, latitude: number, accuracy = 8) =>
	page.evaluate(
		([lat, acc]) =>
			(window as unknown as { sendFix: (a: number, b: number) => number }).sendFix(lat, acc),
		[latitude, accuracy] as const
	);

async function startTrip(page: Page) {
	await page.goto('/trips');
	await page.getByRole('button', { name: 'Start trip' }).click();
	const sheet = page.getByTestId('start-trip-sheet');
	const start = sheet.getByRole('button', { name: 'Start', exact: true });
	await expect(start).toBeEnabled();
	await sheet.getByLabel('Start odometer *').fill(String(VEHICLE_CAMRY.initialMileage));
	await start.click();
	await expect(page.getByTestId('active-trip-banner')).toBeVisible();
}

test.describe('Automatic check-ins during a trip', () => {
	test.beforeEach(async ({ context, page }) => {
		await addSessionCookie(context);
		await fakeGeolocation(page);
	});

	test('keep accurate points every 1 km while VROOM is open', async ({ page }) => {
		const sent = await mockTrips(page, { locationEnabled: true, locationPrecision: 'exact' });
		await startTrip(page);

		const banner = page.getByTestId('active-trip-banner');
		await expect(banner.getByText('Checking in automatically')).toBeAttached();
		await expect.poll(() => sendFix(page, 45.0001)).toBe(1);

		await sendFix(page, 45.02, 300);
		await sendFix(page, 45.011);
		await expect.poll(() => sent.filter(p => p.kind === 'auto').length).toBe(1);
		expect(sent.find(p => p.kind === 'auto')?.latE6).toBe(45_011_000);
	});

	test('stay off while location is off', async ({ page }) => {
		const sent = await mockTrips(page, { locationEnabled: false });
		await startTrip(page);

		await expect(page.getByTestId('active-trip-stats')).toBeVisible();
		await expect(page.getByTestId('active-trip-auto')).toHaveCount(0);
		expect(await sendFix(page, 45.011)).toBe(0);
		expect(sent).toEqual([]);
	});
});
