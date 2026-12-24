import { test, expect, type Locator, type Page } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';

const NOT_SAVED = "Your changes to the expense weren't saved";
const QUEUED = "Changes saved offline. They'll sync when you're back online.";
const EDIT_URL = /\/expenses\/expense-maint\/edit/;

async function holdPut(page: Page, answer: 'ok' | 'fail') {
	let release: () => void = () => undefined;
	const held = new Promise<void>(resolve => {
		release = resolve;
	});
	const state = { answered: false, sent: 0, release };
	await page.route(
		url => url.pathname === '/api/v1/expenses/expense-maint',
		async route => {
			if (route.request().method() !== 'PUT') return route.fallback();
			state.sent++;
			await held;
			state.answered = true;
			if (answer === 'ok') return route.fallback();
			return route.fulfill({
				status: 500,
				json: { success: false, message: 'Database unavailable' }
			});
		}
	);
	return state;
}

async function failUndo(page: Page) {
	let sent = 0;
	await page.route(
		url => url.pathname === '/api/v1/expenses/expense-maint',
		route => {
			if (route.request().method() !== 'PUT') return route.fallback();
			sent++;
			if (sent === 1) return route.fallback();
			return route.fulfill({
				status: 500,
				json: { success: false, message: 'Database unavailable' }
			});
		}
	);
}

function toast(page: Page, text: string | RegExp) {
	return page.locator('[data-sonner-toast]').filter({ hasText: text });
}

async function isOnTop(target: Locator) {
	const box = await target.boundingBox();
	if (!box) return false;
	const x = box.x + box.width / 2;
	const y = box.y + box.height / 2;
	return target.evaluate(
		(el, [px, py]) => el.contains(document.elementFromPoint(px!, py!)),
		[x, y]
	);
}

async function editOilChangeAmount(page: Page, viewport = { width: 1280, height: 800 }) {
	await page.setViewportSize(viewport);
	await page.goto('/expenses/expense-maint/edit?returnTo=/expenses');
	await page.getByLabel('Amount *').fill('120.00');
	await page.getByRole('button', { name: 'Save changes' }).click();
}

test.describe('Editing an expense waits for the server', () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test('with the PUT held, the form shows Saving until the PUT answers, then the list shows the new amount', async ({
		page
	}) => {
		const put = await holdPut(page, 'ok');

		await editOilChangeAmount(page);

		await expect(page.getByRole('button', { name: 'Saving...' })).toBeDisabled();
		await expect(page.getByLabel('Amount *')).toBeDisabled();
		await expect(page).toHaveURL(EDIT_URL);
		await expect.poll(() => put.sent).toBe(1);
		expect(put.answered).toBe(false);

		put.release();
		await expect(page).toHaveURL(/\/expenses$/);
		expect(put.answered).toBe(true);
		await expect(toast(page, /Saved \$120\.00/)).toBeVisible();
		const row = page.getByTestId('expense-row').filter({ hasText: 'Oil change' });
		await expect(row.getByText('$120.00')).toBeVisible();
	});

	test('a failed PUT keeps the form open with the reason, and Save sends it again', async ({
		page
	}) => {
		const put = await holdPut(page, 'fail');
		put.release();

		await editOilChangeAmount(page);

		await expect(toast(page, NOT_SAVED)).toHaveCount(1);
		await expect(page.getByTestId('submit-error')).toBeVisible();
		await expect(page).toHaveURL(EDIT_URL);
		await expect(page.getByLabel('Amount *')).toHaveValue('120.00');
		await expect(toast(page, /Saved \$/)).toHaveCount(0);

		await page.getByRole('button', { name: 'Save changes' }).click();
		await expect.poll(() => put.sent).toBe(2);
	});

	test('at 375, the Add button covers neither Retry nor Edit on a row whose Undo failed, even at the end of the list', async ({
		page
	}) => {
		await failUndo(page);

		await editOilChangeAmount(page, { width: 375, height: 600 });
		await expect(page).toHaveURL(/\/expenses$/);
		await toast(page, /Saved \$120\.00/)
			.getByRole('button', { name: 'Undo' })
			.click();

		const row = page.getByTestId('expense-row').filter({ hasText: 'Oil change' });
		await expect(row.getByText(/^Changes not saved:/)).toBeVisible({ timeout: 10_000 });
		await expect(page.getByTestId('expense-row').last()).toContainText('Oil change');
		await page.getByRole('button', { name: 'Close toast' }).click();
		await expect(page.getByText("Couldn't undo your changes to the expense")).toHaveCount(0);
		await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));

		const add = page
			.getByRole('navigation', { name: 'Main' })
			.getByRole('link', { name: 'Add expense' });
		const addTop = (await add.locator('span').first().boundingBox())!.y;
		const pageEnd = (await page.locator('#main > div > :last-child').last().boundingBox())!;
		expect(pageEnd.y + pageEnd.height).toBeLessThanOrEqual(addTop);

		expect(await isOnTop(row.getByRole('link', { name: /^Edit / }))).toBe(true);
		expect(await isOnTop(row.getByRole('button', { name: /^Retry saving changes/ }))).toBe(true);
	});
});

test.describe('A save that never answers', () => {
	test('times out, keeps the edit on the device, and returns to the list', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.clock.install();
		const bodies: unknown[] = [];
		await page.route(
			url => url.pathname === '/api/v1/expenses/expense-maint',
			async route => {
				if (route.request().method() !== 'PUT') return route.fallback();
				bodies.push(route.request().postDataJSON());
				if (bodies.length === 1) return;
				return route.fallback();
			}
		);

		await editOilChangeAmount(page);
		await expect.poll(() => bodies.length).toBe(1);
		await expect(page).toHaveURL(EDIT_URL);

		await page.clock.fastForward(15_000);
		await expect(toast(page, QUEUED)).toBeVisible();
		await expect(page).toHaveURL(/\/expenses$/);
		await expect(toast(page, NOT_SAVED)).toHaveCount(0);
	});
});

test('a save refused for lack of access stays on the form with no Retry or Undo', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	await page.route(
		url => url.pathname === '/api/v1/expenses/expense-maint',
		async route => {
			if (route.request().method() !== 'PUT') return route.fallback();
			return route.fulfill({ status: 403, json: { success: false, message: 'No access' } });
		}
	);

	await editOilChangeAmount(page);

	const refusal = toast(page, NOT_SAVED);
	await expect(refusal).toBeVisible();
	await expect(refusal.getByRole('button', { name: /^(Retry|Undo)$/ })).toHaveCount(0);
	await expect(page.getByTestId('submit-error')).toBeVisible();
	await expect(page).toHaveURL(EDIT_URL);
});
