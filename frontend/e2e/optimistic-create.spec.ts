import { test, expect, type Locator, type Page } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';

type Box = { x: number; y: number; width: number; height: number };

const SAVE_CLICK_POINT = { x: 20, y: 4 };
const CLOCK_STEP_MS = 50;
const CLOCK_START = Date.parse('2026-06-15T10:00:00.000Z');
const PAUSE_AT = CLOCK_START + 3_600_000;

type SteppedClock = { until: (ready: () => Promise<boolean>) => Promise<void> };

async function pauseClock(page: Page): Promise<SteppedClock> {
	await page.clock.pauseAt(PAUSE_AT);
	return {
		until: async ready => {
			await expect
				.poll(async () => {
					if (await ready()) return true;
					await page.clock.runFor(CLOCK_STEP_MS);
					return false;
				})
				.toBe(true);
		}
	};
}

const shownAndEnabled = (target: Locator) => async () =>
	(await target.isVisible()) && (await target.isEnabled());

async function settledBox(clock: SteppedClock, target: Locator): Promise<Box> {
	const reads: (Box | null)[] = [];
	await clock.until(async () => {
		reads.push(await target.boundingBox());
		const [before, after] = reads.slice(-2);
		return !!after && reads.length > 1 && JSON.stringify(before) === JSON.stringify(after);
	});
	return reads.at(-1)!;
}

async function receivesPointerAt(target: Locator, box: Box, point: { x: number; y: number }) {
	return target.evaluate(
		(el, [px, py]) => el.contains(document.elementFromPoint(px!, py!)),
		[box.x + point.x, box.y + point.y]
	);
}

async function noteToastShownOnClick(target: Locator, toastText: string): Promise<void> {
	await target.evaluate((el, text) => {
		el.addEventListener(
			'click',
			() => {
				const shown = [...document.querySelectorAll('[data-sonner-toast]')].some(
					toast =>
						toast.textContent?.includes(text) && toast.getAttribute('data-removed') !== 'true'
				);
				document.documentElement.dataset['toastShownOnClick'] = String(shown);
			},
			{ capture: true, once: true }
		);
	}, toastText);
}

async function fillCarWash(page: Page): Promise<void> {
	await page.goto('/expenses/new');
	await page.getByRole('radio', { name: 'Misc' }).click();
	await page.getByLabel('Amount *').fill('12.34');
	await page.getByRole('button', { name: /More details/ }).click();
	await page.getByLabel('Description (optional)').fill('Car wash on Elm');
}

async function addCarWash(page: Page): Promise<void> {
	await fillCarWash(page);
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

		await page.clock.install({ time: CLOCK_START });

		await fillCarWash(page);
		const clock = await pauseClock(page);
		await page.getByRole('button', { name: 'Save expense' }).click();

		const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Saved $12.34' });
		const undo = toast.getByRole('button', { name: 'Undo' });
		await clock.until(() => undo.isVisible());
		await clock.until(async () => /\/expenses$/.test(page.url()));

		const addExpense = page.getByRole('link', { name: 'Add expense' }).filter({ visible: true });
		await clock.until(shownAndEnabled(addExpense));
		await addExpense.click();
		await clock.until(async () => /\/expenses\/new/.test(page.url()));
		const misc = page.getByRole('radio', { name: 'Misc' });
		await clock.until(shownAndEnabled(misc));
		await misc.click();
		await clock.until(() => misc.isChecked());
		const amount = page.getByLabel('Amount *');
		await clock.until(shownAndEnabled(amount));
		await amount.fill('9.99');

		const save = page.getByRole('button', { name: 'Save expense' });
		await clock.until(shownAndEnabled(save));
		await expect(undo).toBeVisible();
		const toastBox = await settledBox(clock, toast);
		const saveBox = await settledBox(clock, save);
		expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(saveBox.y);
		expect(await receivesPointerAt(save, saveBox, SAVE_CLICK_POINT)).toBe(true);
		await noteToastShownOnClick(save, 'Saved $12.34');
		await expect(toast).toBeVisible();
		await save.click({ position: SAVE_CLICK_POINT });
		await expect(page.locator('html')).toHaveAttribute('data-toast-shown-on-click', 'true');
		await page.clock.resume();

		await expect(page).toHaveURL(/\/expenses$/);
		await expect.poll(() => posts.length).toBe(2);
	});
});
