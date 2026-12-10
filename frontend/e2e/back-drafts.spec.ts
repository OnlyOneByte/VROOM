import { type Page, expect, test } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';
import { mockAnalytics } from './support/mock-analytics';

async function followInAppLink(page: Page, href: string) {
	await page.evaluate(target => {
		const link = document.createElement('a');
		link.href = target;
		link.textContent = 'In-app link';
		link.addEventListener('click', () => queueMicrotask(() => link.remove()));
		document.body.append(link);
	}, href);
	await page.getByRole('link', { name: 'In-app link' }).dispatchEvent('click');
}

function moreDetailSummary(page: Page) {
	return page
		.locator('summary')
		.filter({ has: page.getByRole('heading', { name: 'More detail', exact: true }) });
}

function moreDetail(page: Page) {
	return moreDetailSummary(page).locator('..');
}

test.describe('Drafts and open sections on Back', () => {
	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	test('a half-filled new expense is still there after leaving and pressing Back', async ({
		page
	}) => {
		await mockApi(page);
		await page.goto('/vehicles');
		await followInAppLink(page, '/expenses/new');
		await page.getByLabel('Amount *').fill('42.17');

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		await expect(page.getByLabel('Amount *')).toHaveValue('42.17');
	});

	test('Cancel throws the draft away, so Back opens an empty form', async ({ page }) => {
		await mockApi(page);
		await page.goto('/vehicles');
		await followInAppLink(page, '/expenses/new?returnTo=/vehicles');
		await page.getByLabel('Amount *').fill('42.17');

		await page.getByRole('button', { name: 'Cancel' }).first().click();
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		await expect(page.getByLabel('Amount *')).toHaveValue('');
	});

	test('on a phone, an opened chart group stays open after leaving and pressing Back', async ({
		page
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await mockAnalytics(page);
		await page.goto('/vehicles');
		await followInAppLink(page, '/analytics?tab=fuel-stats');
		const group = moreDetail(page);
		await expect(group).not.toHaveAttribute('open');
		await moreDetailSummary(page).click();
		await expect(group).toHaveAttribute('open');

		await followInAppLink(page, '/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
		await page.goBack();

		await expect(moreDetail(page)).toHaveAttribute('open');
	});
});
