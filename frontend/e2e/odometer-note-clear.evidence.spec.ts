import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	fulfillPage,
	mockApi
} from './support/mock-api';

const NOTE = 'Oil change visit';
const ENTRY_ID = 'odo-1';
const EDIT_URL = `/vehicles/${VEHICLE_CAMRY.id}/odometer/${ENTRY_ID}/edit`;
const TAB_URL = `/vehicles/${VEHICLE_CAMRY.id}?tab=odometer`;

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

interface StoredReading {
	id: string;
	vehicleId: string;
	odometer: number;
	recordedAt: string;
	note: string | null;
	canEdit: boolean;
	canDelete: boolean;
	createdAt: string;
	updatedAt: string;
}

function freshReading(): StoredReading {
	return {
		id: ENTRY_ID,
		vehicleId: VEHICLE_CAMRY.id,
		odometer: 42000,
		recordedAt: '2024-03-10T12:00:00.000Z',
		note: NOTE,
		canEdit: true,
		canDelete: true,
		createdAt: '2024-03-10T12:00:00.000Z',
		updatedAt: '2024-03-10T12:00:00.000Z'
	};
}

const historyRow = (reading: StoredReading) => ({
	odometer: reading.odometer,
	recordedAt: reading.recordedAt,
	source: 'manual',
	sourceId: reading.id,
	note: reading.note,
	updatedAt: reading.updatedAt
});

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function mockReadingServer(page: Page) {
	let reading = freshReading();
	const puts: Array<Record<string, unknown>> = [];

	await page.route(
		url => url.pathname === `/api/v1/odometer/entry/${ENTRY_ID}`,
		route => fulfillData(route, reading)
	);
	await page.route(
		url => url.pathname === `/api/v1/odometer/${VEHICLE_CAMRY.id}`,
		route => fulfillPage(route, [reading])
	);
	await page.route(
		url => url.pathname === `/api/v1/odometer/${VEHICLE_CAMRY.id}/history`,
		route => fulfillPage(route, [historyRow(reading)])
	);
	await page.route(
		url => url.pathname === `/api/v1/odometer/${ENTRY_ID}`,
		route => {
			if (route.request().method() !== 'PUT') return route.fallback();
			const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
			puts.push(body);
			const sent: Partial<StoredReading> = Object.fromEntries(
				(['odometer', 'recordedAt', 'note'] as const)
					.filter(key => body[key] !== undefined)
					.map(key => [key, body[key]])
			);
			reading = { ...reading, ...sent, updatedAt: '2024-03-11T12:00:00.000Z' };
			return fulfillData(route, reading);
		}
	);

	return { puts };
}

test.describe('Clearing an odometer reading note', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`an emptied note is cleared and stays empty after a reload at ${width}px in ${theme}`, async ({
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
				const server = await mockReadingServer(page);

				await page.setViewportSize({ width, height: 800 });
				await page.goto(TAB_URL);
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);

				const readings = page.getByRole('region', { name: /1 reading/ });
				await expect(readings).toBeVisible();
				await expect(readings.getByText(NOTE)).toBeVisible();
				await capture(page, testInfo, `before-list-${width}-${theme}`);

				await page.goto(EDIT_URL);
				const note = page.locator('#note');
				await expect(note).toHaveValue(NOTE);
				await capture(page, testInfo, `before-edit-${width}-${theme}`);

				await note.fill('');
				await page.getByRole('button', { name: 'Save reading' }).click();
				await expect.poll(() => server.puts.length).toBe(1);
				expect(server.puts[0]).toHaveProperty('note', '');
				await expect(page).toHaveURL(/\/vehicles\/vehicle-camry\?tab=odometer$/);

				await page.reload();
				await expect(readings).toBeVisible();
				await expect(readings.getByRole('listitem')).toHaveCount(1);
				await expect(page.getByText(NOTE)).toHaveCount(0);
				await capture(page, testInfo, `after-list-${width}-${theme}`);

				await page.goto(EDIT_URL);
				await expect(note).toHaveValue('');
				await expect(page.getByText('0/500')).toBeVisible();
				await capture(page, testInfo, `after-edit-${width}-${theme}`);
				expect(server.puts).toHaveLength(1);
			});
		}
	}
});
