import { test, expect } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';
import { scanA11y } from './support/axe';

test.describe('Date pickers', () => {
	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
	});

	test('jump to a past month, type a date, and stay axe clean', async ({ page }, testInfo) => {
		await page.goto('/expenses/new');
		await page.getByLabel('Date *').click();
		const popup = page.getByRole('dialog');
		const year = popup.getByLabel('Select a year');
		await expect(year).toBeVisible();
		expect((await scanA11y(page, testInfo, 'date-picker-open')).ids).toEqual([]);

		const box = await popup.boundingBox();
		await year.selectOption('2019');
		await popup.getByLabel('Select a month').selectOption('2');
		await expect(popup.locator('[data-bits-day][data-value="2019-02-28"]')).toBeVisible();
		expect(await popup.boundingBox()).toEqual(box);
		await popup.getByLabel('Select a month').selectOption('3');
		await expect(popup.locator('[data-bits-day][data-value="2019-03-31"]')).toBeVisible();
		expect(await popup.boundingBox()).toEqual(box);

		const typed = popup.getByLabel('Type a date');
		await typed.fill('2/30/2019');
		await typed.press('Enter');
		await expect(popup.getByRole('alert')).toHaveText(/That date doesn't exist/);
		await expect(page.getByLabel('Date *')).toHaveText(/Today/);

		await typed.fill('3/14/2015');
		await typed.press('Enter');
		await expect(popup).toBeHidden();
		await expect(page.getByLabel('Date *')).toHaveText(/Mar 14, 2015/);
	});

	test('the range picker keeps its size across months and stays axe clean', async ({
		page
	}, testInfo) => {
		await page.goto('/expenses');
		await page.getByRole('button', { name: 'Filters' }).click();
		await page
			.getByRole('dialog', { name: 'Filters' })
			.getByRole('button', { name: 'Date range' })
			.click();
		const popup = page.getByRole('dialog').last();
		const year = popup.getByLabel('Select a year').first();
		await expect(year).toBeVisible();
		expect((await scanA11y(page, testInfo, 'date-range-picker-open')).ids).toEqual([]);

		const box = await popup.boundingBox();
		await year.selectOption('2015');
		await popup.getByLabel('Select a month').first().selectOption('2');
		await expect(popup.locator('[data-bits-day][data-value="2015-02-28"]')).toBeVisible();
		expect(await popup.boundingBox()).toEqual(box);
		await popup.getByRole('button', { name: 'Next' }).click();
		await expect(popup.locator('[data-bits-day][data-value="2015-03-31"]')).toBeVisible();
		expect(await popup.boundingBox()).toEqual(box);
	});
});
