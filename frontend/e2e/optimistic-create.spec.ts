import { test, expect, type Locator, type Page } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';

type Box = { x: number; y: number; width: number; height: number };

const SAVE_CLICK_POINT = { x: 20, y: 4 };

async function settledBox(target: Locator): Promise<Box> {
	const reads: (Box | null)[] = [];
	await expect
		.poll(async () => {
			reads.push(await target.boundingBox());
			const [before, after] = reads.slice(-2);
			return !!after && reads.length > 1 && JSON.stringify(before) === JSON.stringify(after);
		})
		.toBe(true);
	return reads.at(-1)!;
}

async function receivesPointerAt(target: Locator, box: Box, point: { x: number; y: number }) {
	return target.evaluate(
		(el, [px, py]) => el.contains(document.elementFromPoint(px!, py!)),
		[box.x + point.x, box.y + point.y]
	);
}

async function addCarWash(page: Page): Promise<void> {
	await page.goto('/expenses/new');
	await page.getByRole('radio', { name: 'Misc' }).click();
	await page.getByLabel('Amount *').fill('12.34');
	await page.getByRole('button', { name: /More details/ }).click();
	await page.getByLabel('Description (optional)').fill('Car wash on Elm');
	await page.getByRole('button', { name: 'Save expense' }).click();
}

test.describe('Adding an expense does not wait for the server', () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test('with a slow server, the new row is on the list, marked Unsynced, before the save returns', async ({
		page
	}) => {
		let answered = false;
		await page.route(
			url => url.pathname === '/api/v1/expenses',
			async route => {
				if (route.request().method() !== 'POST') return route.fallback();
				await new Promise(resolve => setTimeout(resolve, 2000));
				answered = true;
				await route.fallback();
			}
		);

		await addCarWash(page);

		await expect(page).toHaveURL(/\/expenses$/);
		const row = page.getByTestId('expense-row').filter({ hasText: 'Car wash on Elm' });
		await expect(row).toBeVisible();
		await expect(row.getByText('Unsynced')).toBeVisible();
		expect(answered).toBe(false);
	});

	test('a refused save stays on its row with the reason, is announced, survives a reload, and Edit brings back what was typed', async ({
		page
	}) => {
		await page.route(
			url => url.pathname === '/api/v1/expenses',
			async route => {
				if (route.request().method() !== 'POST') return route.fallback();
				await route.fulfill({
					status: 400,
					contentType: 'application/json',
					body: JSON.stringify({ success: false, message: 'That vehicle was archived' })
				});
			}
		);

		await addCarWash(page);

		const row = page.getByTestId('expense-row').filter({ hasText: 'Car wash on Elm' });
		await expect(row.getByText('Not saved: That vehicle was archived')).toBeVisible();
		await expect(page.getByText(/wasn't saved/)).toBeVisible();

		await page.reload();
		await expect(row.getByText(/Not saved:/)).toBeVisible();

		await row.getByRole('link', { name: /^Edit / }).click();
		await expect(page.getByLabel('Amount *')).toHaveValue('12.34');
		const description = page.getByLabel('Description (optional)');
		if (!(await description.isVisible()))
			await page.getByRole('button', { name: /More details/ }).click();
		await expect(description).toHaveValue('Car wash on Elm');
		await expect(page.getByRole('radio', { name: 'Misc' })).toBeChecked();
	});

	test('at 375, the Saved toast never blocks Save on the next entry', async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 667 });
		const posts: string[] = [];
		await page.route(
			url => url.pathname === '/api/v1/expenses',
			route => {
				if (route.request().method() === 'POST') posts.push(route.request().url());
				return route.fallback();
			}
		);

		await addCarWash(page);
		await expect(page).toHaveURL(/\/expenses$/);
		await expect(page.getByText(/^Saved \$12\.34/)).toBeVisible();
		const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Saved $12.34' });
		const undo = toast.getByRole('button', { name: 'Undo' });
		await expect(undo).toBeVisible();
		await toast.hover();

		await page.getByRole('link', { name: 'Add expense' }).filter({ visible: true }).press('Enter');
		await expect(page).toHaveURL(/\/expenses\/new/);
		const misc = page.getByRole('radio', { name: 'Misc' });
		await misc.press('Space');
		await expect(misc).toBeChecked();
		await page.getByLabel('Amount *').fill('9.99');

		const save = page.getByRole('button', { name: 'Save expense' });
		await expect(undo).toBeVisible();
		const toastBox = await settledBox(toast);
		const saveBox = await settledBox(save);
		expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(saveBox.y);
		expect(await receivesPointerAt(save, saveBox, SAVE_CLICK_POINT)).toBe(true);
		await expect(undo).toBeVisible();
		await save.click({ position: SAVE_CLICK_POINT });

		await expect(page).toHaveURL(/\/expenses$/);
		await expect.poll(() => posts.length).toBe(2);
	});
});
