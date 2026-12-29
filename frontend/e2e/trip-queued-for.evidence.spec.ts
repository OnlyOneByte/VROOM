import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
	BACKEND_ERROR_CODES,
	E2E_USER,
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	fulfillError,
	mockApi
} from './support/mock-api';
import type { LocalTrip } from '#lib/active-trip/trip-queue.ts';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;
const OTHER_ACCOUNT = 'e2e-user-2';
const DRAFT_ID = 'draft-1';

const queuedTrip = (overrides: Partial<LocalTrip>): LocalTrip => ({
	clientId: 'client-1',
	serverId: DRAFT_ID,
	vehicleId: VEHICLE_CAMRY.id,
	vehicleName: 'Toyota Camry',
	distanceUnit: 'miles',
	startOdometer: 42000,
	purpose: 'business',
	startedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
	points: [],
	sentPoints: 0,
	end: null,
	discarded: false,
	...overrides
});

const checkin = {
	clientId: 'point-1',
	recordedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
	latE6: 45_000_000,
	lngE6: -100_000_000,
	kind: 'manual' as const
};

const STATES = [
	{
		name: 'running',
		trip: queuedTrip({ points: [checkin] }),
		status: /Trip ·/,
		note: "Saved on this device until you're online"
	},
	{
		name: 'ended',
		trip: queuedTrip({
			points: [checkin],
			sentPoints: 1,
			end: {
				endOdometer: 42012,
				tripDate: new Date().toISOString().slice(0, 10),
				endedAt: new Date().toISOString()
			}
		}),
		status: 'Trip ended · waiting to sync',
		note: null
	},
	{
		name: 'discarding',
		trip: queuedTrip({ points: [checkin], discarded: true }),
		status: 'Discarding · waiting to sync',
		note: null
	}
];

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function serveAsOtherAccount(page: Page) {
	const queuedFor: string[] = [];
	await page.route(
		url => url.pathname.startsWith('/api/v1/trips/active'),
		route => {
			const sentFor = route.request().headers()['x-queued-for'];
			if (sentFor) queuedFor.push(sentFor);
			if (sentFor && sentFor !== OTHER_ACCOUNT) {
				return fulfillError(
					route,
					412,
					'QueuedForOtherAccountError',
					'These changes were saved for a different account. Sign in to that account to send them.'
				);
			}
			if (route.request().method() === 'GET') return fulfillData(route, []);
			return fulfillError(route, 404, BACKEND_ERROR_CODES.notFound, 'Trip not found');
		}
	);
	return queuedFor;
}

function seedQueue(page: Page, owner: string, trip: LocalTrip) {
	return page.evaluate(
		([key, value]) =>
			new Promise<void>((resolve, reject) => {
				const open = indexedDB.open('vroom_trips', 1);
				open.onupgradeneeded = () => open.result.createObjectStore('checkins');
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const db = open.result;
					const tx = db.transaction('checkins', 'readwrite');
					tx.objectStore('checkins').put(value, key);
					tx.oncomplete = () => {
						db.close();
						resolve();
					};
					tx.onerror = () => reject(tx.error);
				};
			}),
		[owner, trip] as const
	);
}

function readQueue(page: Page, owner: string) {
	return page.evaluate(
		key =>
			new Promise<unknown>((resolve, reject) => {
				const open = indexedDB.open('vroom_trips', 1);
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const db = open.result;
					const read = db.transaction('checkins').objectStore('checkins').get(key);
					read.onsuccess = () => {
						db.close();
						resolve(read.result ?? null);
					};
					read.onerror = () => reject(read.error);
				};
			}),
		owner
	);
}

test.describe('A queued trip replayed while another account holds the session', () => {
	test.use({ serviceWorkers: 'block' });

	for (const state of STATES) {
		for (const width of WIDTHS) {
			for (const theme of THEMES) {
				test(`keeps the ${state.name} trip on this device at ${width}px in ${theme}`, async ({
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
					const queuedFor = await serveAsOtherAccount(page);
					await page.setViewportSize({ width, height: 800 });

					await page.goto('/trips');
					await seedQueue(page, E2E_USER.id, state.trip);
					await page.reload();

					const root = page.locator('html');
					if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
					else await expect(root).not.toHaveClass(/\bdark\b/);

					const banner = page.getByTestId('active-trip-banner');
					await expect(banner).toBeVisible();
					await expect(banner.getByTestId('active-trip-stats')).toHaveText(state.status);
					if (state.note) await expect(banner.getByText(state.note)).toBeVisible();
					await expect.poll(() => queuedFor.length).toBeGreaterThan(0);
					expect(new Set(queuedFor)).toEqual(new Set([E2E_USER.id]));
					await expect(page.getByText('This trip is no longer in progress')).toHaveCount(0);
					await capture(page, testInfo, `trip-kept-${state.name}-${width}-${theme}`);

					expect(await readQueue(page, E2E_USER.id)).toEqual(state.trip);
				});
			}
		}
	}
});
