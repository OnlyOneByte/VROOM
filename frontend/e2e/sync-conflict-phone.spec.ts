import { expect, test } from '@playwright/test';
import {
	E2E_USER,
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	BACKEND_ERROR_CODES,
	fulfillError,
	mockApi
} from './support/mock-api';

const QUEUED = {
	id: 'offline_1_conflict',
	clientId: 'client-conflict',
	vehicleId: VEHICLE_CAMRY.id,
	tags: ['oil'],
	category: 'maintenance',
	amount: 42,
	date: '2026-01-05T12:00:00.000Z',
	description: 'Oil change at the garage',
	timestamp: 1,
	synced: false,
	version: '3.0'
};

test.use({ viewport: { width: 375, height: 667 } });

test('on a short phone the conflict choices stay on screen and easy to tap', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await context.addInitScript(
		([key, row]) => {
			if (!localStorage.getItem(key as string))
				localStorage.setItem(key as string, JSON.stringify([row]));
		},
		[`vroom_offline_expenses:${E2E_USER.id}`, QUEUED] as const
	);
	await mockApi(page);
	await page.route(
		url => url.pathname === '/api/v1/expenses',
		route =>
			route.request().method() === 'POST'
				? fulfillData(route, {
						id: 'server-1',
						vehicleId: VEHICLE_CAMRY.id,
						userId: E2E_USER.id,
						tags: ['service'],
						category: 'maintenance',
						expenseAmount: 40,
						date: '2026-01-06T12:00:00.000Z',
						description: 'Edited on the laptop',
						createdAt: '2026-01-05T12:00:00.000Z',
						updatedAt: '2026-01-06T09:00:00.000Z'
					})
				: route.fallback()
	);
	await page.route(
		url => url.pathname === '/api/v1/expenses/server-1',
		route => fulfillError(route, 500, BACKEND_ERROR_CODES.internal, 'Server Error')
	);

	await page.goto('/dashboard');
	const dialog = page.getByRole('dialog', { name: 'Sync conflict detected' });
	await expect(dialog).toBeVisible({ timeout: 30_000 });
	await dialog.getByRole('button', { name: /Keep my version/ }).click();
	await expect(dialog.getByText("Couldn't save your choice")).toBeVisible();

	for (const name of [/Keep my version/, /Keep server version/, /Skip/]) {
		const box = await dialog.getByRole('button', { name }).boundingBox();
		expect(box, `${name} is laid out`).not.toBeNull();
		expect(box!.height, `${name} is at least 40px tall`).toBeGreaterThanOrEqual(40);
		expect(box!.y + box!.height, `${name} is on screen`).toBeLessThanOrEqual(667);
	}
	const title = await dialog.getByRole('heading', { name: 'Sync conflict detected' }).boundingBox();
	expect(title!.y, 'the title is on screen').toBeGreaterThanOrEqual(0);

	const versions = await dialog.getByRole('region', { name: 'Both versions' }).boundingBox();
	const amount = await dialog.getByText('$42.00').boundingBox();
	expect(amount!.y + amount!.height, 'your amount shows without scrolling').toBeLessThanOrEqual(
		versions!.y + versions!.height
	);
});
