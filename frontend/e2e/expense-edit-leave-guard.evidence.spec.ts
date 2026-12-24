import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { BackendExpenseResponse } from '#lib/types/index.ts';
import {
	E2E_USER,
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';

const EXPENSE_ID = 'expense-brakes';
const DESCRIPTION = 'Brake pads';
const EDIT_URL = `/expenses/${EXPENSE_ID}/edit?returnTo=/expenses`;

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

function storedExpense(): BackendExpenseResponse {
	return {
		id: EXPENSE_ID,
		vehicleId: VEHICLE_CAMRY.id,
		userId: E2E_USER.id,
		category: 'maintenance',
		expenseAmount: 89.99,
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

async function holdExpensePut(page: Page) {
	const stored = storedExpense();
	const state = { sent: 0, answered: false };
	let release: () => void = () => {};
	const gate = new Promise<void>(resolve => (release = resolve));
	await mockApi(page, { expenses: [stored] });
	await page.route(
		url => url.pathname === `/api/v1/expenses/${EXPENSE_ID}`,
		async route => {
			if (route.request().method() !== 'PUT') return route.fallback();
			state.sent++;
			const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
			await gate;
			const { expectedUpdatedAt: _expected, timeZone: _zone, ...fields } = body;
			Object.assign(stored, fields, { updatedAt: '2024-03-13T12:00:00.000Z' });
			await fulfillData(route, { canEdit: true, canDelete: true, ...stored });
			state.answered = true;
		}
	);
	return { state, release };
}

function leavingIsHeld(page: Page) {
	return page.evaluate(() => {
		const event = new Event('beforeunload', { cancelable: true });
		window.dispatchEvent(event);
		return event.defaultPrevented;
	});
}

test.describe('Leaving the page while an expense edit is still saving', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`the browser asks before leaving until the save lands at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				const put = await holdExpensePut(page);
				const dialogs: string[] = [];
				page.on('dialog', dialog => {
					dialogs.push(dialog.type());
					void dialog.dismiss();
				});

				await page.setViewportSize({ width, height: 800 });
				await page.goto(EDIT_URL);
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);
				await page.getByLabel('Amount *').fill('120.00');
				await page.getByRole('button', { name: 'Save changes' }).click();

				await expect(page).toHaveURL(/\/expenses$/);
				const row = page.getByTestId('expense-row').filter({ hasText: DESCRIPTION });
				await expect(row.getByText('$120.00')).toBeVisible();
				await expect.poll(() => put.state.sent).toBe(1);
				expect(put.state.answered).toBe(false);
				expect(await leavingIsHeld(page)).toBe(true);
				await capture(page, testInfo, `saving-${width}-${theme}`);

				await page.close({ runBeforeUnload: true });
				await expect.poll(() => dialogs).toEqual(['beforeunload']);
				expect(page.isClosed()).toBe(false);
				await expect(page).toHaveURL(/\/expenses$/);
				await expect(row.getByText('$120.00')).toBeVisible();
				await capture(page, testInfo, `stayed-after-dismissing-${width}-${theme}`);

				put.release();
				await expect.poll(() => put.state.answered).toBe(true);
				await expect.poll(() => leavingIsHeld(page)).toBe(false);
				await capture(page, testInfo, `saved-${width}-${theme}`);

				await page.reload();
				await expect(row.getByText('$120.00')).toBeVisible();
				expect(dialogs).toEqual(['beforeunload']);
				await capture(page, testInfo, `reloaded-without-asking-${width}-${theme}`);
			});
		}
	}
});
