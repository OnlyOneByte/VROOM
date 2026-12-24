import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { BackendExpenseResponse } from '#lib/types/index.ts';
import {
	E2E_USER,
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';
import { leavingIsHeld } from './support/leave-guard';

const EXPENSE_ID = 'expense-oil';
const DESCRIPTION = 'Oil and filter';
const READING = /12,000 mi/;
const EDIT_URL = `/expenses/${EXPENSE_ID}/edit?returnTo=/expenses`;

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

function storedExpense(): BackendExpenseResponse {
	return {
		id: EXPENSE_ID,
		vehicleId: VEHICLE_CAMRY.id,
		userId: E2E_USER.id,
		category: 'maintenance',
		expenseAmount: 64.5,
		date: '2024-03-12T12:00:00.000Z',
		mileage: 12000,
		description: DESCRIPTION,
		tags: [],
		createdAt: '2024-03-12T12:00:00.000Z',
		updatedAt: '2024-03-12T12:00:00.000Z'
	};
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

function waitForExpensePut(page: Page) {
	return page.waitForResponse(
		response =>
			response.request().method() === 'PUT' &&
			new URL(response.url()).pathname === `/api/v1/expenses/${EXPENSE_ID}` &&
			response.status() >= 200 &&
			response.status() < 300
	);
}

async function mockExpenseServer(page: Page) {
	const stored = storedExpense();
	const puts: Array<Record<string, unknown>> = [];
	await mockApi(page, { expenses: [stored] });
	await page.route(
		url => url.pathname === `/api/v1/expenses/${EXPENSE_ID}`,
		route => {
			if (route.request().method() !== 'PUT') return route.fallback();
			const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
			puts.push(body);
			const { expectedUpdatedAt: _expected, timeZone: _zone, ...fields } = body;
			Object.assign(stored, fields, { updatedAt: '2024-03-13T12:00:00.000Z' });
			return fulfillData(route, { canEdit: true, canDelete: true, ...stored });
		}
	);
	return { puts, stored };
}

test.describe('Clearing the mileage on an expense', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`an emptied mileage is cleared and stays empty after a reload at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				const server = await mockExpenseServer(page);

				await page.setViewportSize({ width, height: 800 });
				await page.goto('/expenses');
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);

				const row = page.getByTestId('expense-row').filter({ hasText: DESCRIPTION });
				await expect(row).toBeVisible();
				await expect(row.getByText(READING)).toBeVisible();
				await capture(page, testInfo, `before-list-${width}-${theme}`);

				await page.goto(EDIT_URL);
				const mileage = page.locator('#mileage');
				await expect(mileage).toHaveValue('12000');
				await capture(page, testInfo, `before-edit-${width}-${theme}`);

				await mileage.fill('');
				const saved = waitForExpensePut(page);
				await page.getByRole('button', { name: 'Save changes' }).click();
				await saved;
				expect(server.puts).toHaveLength(1);
				expect(server.puts[0]).toHaveProperty('mileage', null);
				expect(server.puts[0]).not.toHaveProperty('volume');
				await expect(page).toHaveURL(url => url.pathname === '/expenses');
				await expect.poll(() => leavingIsHeld(page)).toBe(false);

				await page.reload();
				await expect(row).toBeVisible();
				await expect(row.getByText(READING)).toHaveCount(0);
				await capture(page, testInfo, `after-list-${width}-${theme}`);

				await page.goto(EDIT_URL);
				await expect(page.getByLabel('Amount *')).toHaveValue(/^64\.50?$/);
				await expect(mileage).toHaveValue('');
				await capture(page, testInfo, `after-edit-${width}-${theme}`);
				expect(server.puts).toHaveLength(1);
				expect(server.stored['mileage']).toBeNull();
			});
		}
	}
});
