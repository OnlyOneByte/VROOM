import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { BACKEND_EXPENSES, addSessionCookie, fulfillData, mockApi } from './support/mock-api';

type Row = Record<string, unknown> & { id: string };

const OIL = 'expense-maint';
const FILL_UP = 'expense-fuel';
const ELSEWHERE = '2024-03-12T09:00:00.000Z';
const REQUEST_ONLY = new Set(['timeZone', 'expectedUpdatedAt']);

const VIEWPORTS = [
	{ name: '375', width: 375, height: 812 },
	{ name: '1280', width: 1280, height: 800 }
] as const;
const THEMES = ['light', 'dark'] as const;

function seedRows(oil: Record<string, unknown> = { mileage: 44000 }): Row[] {
	return BACKEND_EXPENSES.map(row => (row.id === OIL ? { ...row, ...oil } : { ...row }));
}

function editsOf(body: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(body).filter(([key]) => !REQUEST_ONLY.has(key)));
}

async function storePartialUpdates(page: Page, rows: Row[], refuseFirst?: (row: Row) => void) {
	const sent: Record<string, unknown>[] = [];
	await page.route(
		url => /^\/api\/v1\/expenses\/[^/]+$/.test(url.pathname),
		async route => {
			const request = route.request();
			if (request.method() !== 'PUT') return route.fallback();
			const id = new URL(request.url()).pathname.split('/').at(-1);
			const row = rows.find(r => r.id === id);
			if (!row) return route.fallback();
			const body = editsOf(request.postDataJSON() as Record<string, unknown>);
			sent.push(body);
			if (refuseFirst && sent.length === 1) {
				refuseFirst(row);
				return route.fulfill({
					status: 409,
					json: {
						success: false,
						error: {
							code: 'EXPENSE_CHANGED',
							message: 'This expense changed',
							details: { updatedAt: row['updatedAt'] }
						}
					}
				});
			}
			Object.assign(row, body, { updatedAt: `2024-03-20T12:00:0${sent.length}.000Z` });
			return fulfillData(route, { canEdit: true, canDelete: true, ...row });
		}
	);
	return sent;
}

async function openEdit(page: Page, id: string) {
	await page.goto(`/expenses/${id}/edit?returnTo=/expenses`);
	await expect(page.getByLabel('Amount *')).toBeVisible();
}

async function saveAndWait(page: Page, id: string) {
	const answered = page.waitForResponse(
		response =>
			response.request().method() === 'PUT' &&
			new URL(response.url()).pathname === `/api/v1/expenses/${id}`
	);
	await page.getByRole('button', { name: 'Save changes' }).click();
	await answered;
	await expect(page).toHaveURL(/\/expenses$/);
}

function categoryRadio(page: Page, name: string) {
	return page
		.getByRole('radiogroup', { name: 'Category *' })
		.getByRole('radio', { name, exact: true });
}

async function chooseCategory(page: Page, name: string) {
	await categoryRadio(page, name).click();
	await expect(categoryRadio(page, name)).toBeChecked();
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

for (const viewport of VIEWPORTS) {
	for (const theme of THEMES) {
		const tag = `${viewport.name}-${theme}`;

		test.describe(`Clearing fields in an online expense edit (${tag})`, () => {
			test.beforeEach(async ({ page, context }) => {
				await page.setViewportSize({ width: viewport.width, height: viewport.height });
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
			});

			test('an emptied odometer is sent as null and stays empty after a reload', async ({
				page
			}, testInfo) => {
				const rows = seedRows();
				await mockApi(page, { expenses: rows });
				const sent = await storePartialUpdates(page, rows);

				await openEdit(page, OIL);
				const odometer = page.locator('#mileage');
				await expect(odometer).toHaveValue('44000');
				await odometer.fill('');
				await expect(odometer).toHaveValue('');
				await capture(page, testInfo, `odometer-cleared-${tag}`);
				await saveAndWait(page, OIL);

				expect(sent.at(-1)).toHaveProperty('mileage', null);
				expect(rows.find(r => r.id === OIL)?.['mileage']).toBeNull();

				await openEdit(page, OIL);
				await expect(page.getByLabel('Amount *')).toHaveValue('89.99');
				await expect(page.locator('#mileage')).toHaveValue('');
				await capture(page, testInfo, `odometer-empty-after-reload-${tag}`);
			});

			test('a fill-up recategorised as maintenance drops its volume, and it stays gone after a reload', async ({
				page
			}, testInfo) => {
				const rows = seedRows();
				await mockApi(page, { expenses: rows });
				const sent = await storePartialUpdates(page, rows);

				await openEdit(page, FILL_UP);
				await expect(page.locator('#volume')).toHaveValue('12.5');
				await chooseCategory(page, 'Maintenance');
				await expect(page.locator('#volume')).toHaveCount(0);
				await capture(page, testInfo, `fill-up-recategorised-${tag}`);
				await saveAndWait(page, FILL_UP);

				expect(sent.at(-1)).toMatchObject({ category: 'maintenance', volume: null });
				expect(rows.find(r => r.id === FILL_UP)?.['volume']).toBeNull();

				await openEdit(page, FILL_UP);
				await expect(categoryRadio(page, 'Maintenance')).toBeChecked();
				await chooseCategory(page, 'Fuel');
				await expect(page.locator('#volume')).toHaveValue('');
				await capture(page, testInfo, `fill-up-volume-empty-after-reload-${tag}`);
			});

			test('Apply my changes after a conflict keeps an odometer saved elsewhere that I left blank', async ({
				page
			}, testInfo) => {
				const rows = seedRows({ mileage: undefined });
				await mockApi(page, { expenses: rows });
				const sent = await storePartialUpdates(page, rows, row =>
					Object.assign(row, { mileage: 44000, updatedAt: ELSEWHERE })
				);

				await openEdit(page, OIL);
				await expect(page.locator('#mileage')).toHaveValue('');
				await page.getByLabel('Amount *').fill('120.00');
				await page.getByRole('button', { name: 'Save changes' }).click();
				await expect(page).toHaveURL(/\/expenses$/);

				const apply = page.getByRole('button', { name: 'Apply my changes' }).first();
				await expect(apply).toBeVisible({ timeout: 10_000 });
				await capture(page, testInfo, `conflict-offered-${tag}`);
				const answered = page.waitForResponse(
					response =>
						response.request().method() === 'PUT' &&
						response.status() === 200 &&
						new URL(response.url()).pathname === `/api/v1/expenses/${OIL}`
				);
				await apply.click();
				await answered;

				expect(sent).toHaveLength(2);
				expect(sent.at(-1)).toMatchObject({ mileage: 44000, expenseAmount: 120 });

				await openEdit(page, OIL);
				await expect(page.getByLabel('Amount *')).toHaveValue('120.00');
				await expect(page.locator('#mileage')).toHaveValue('44000');
				await capture(page, testInfo, `conflict-applied-after-reload-${tag}`);
			});
		});
	}
}
