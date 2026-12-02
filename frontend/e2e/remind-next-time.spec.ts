import { expect, test, type Page } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi, VEHICLE_CAMRY } from './support/mock-api';
import { smallTapTargets } from './support/tap-targets';

async function mockReminders(page: Page): Promise<Record<string, unknown>[]> {
	const created: Record<string, unknown>[] = [];
	await page.route('**/api/v1/reminders', async route => {
		if (route.request().method() !== 'POST') {
			return fulfillData(
				route,
				created.map(body => ({ reminder: body, vehicleIds: body['vehicleIds'] }))
			);
		}
		const body = { ...(route.request().postDataJSON() as Record<string, unknown>) };
		const reminder = {
			id: `reminder-${created.length + 1}`,
			userId: 'e2e-user-1',
			description: null,
			type: 'notification',
			actionMode: 'notify',
			nextDueOdometer: null,
			endDate: null,
			nextDueDate: null,
			expenseCategory: null,
			expenseTags: null,
			expenseAmount: null,
			expenseDescription: null,
			expenseSplitConfig: null,
			isActive: true,
			lastTriggeredAt: null,
			createdAt: '2026-12-02T12:00:00.000Z',
			updatedAt: '2026-12-02T12:00:00.000Z',
			...body
		};
		created.push(reminder);
		return fulfillData(route, { reminder, vehicleIds: body['vehicleIds'] }, 201);
	});
	return created;
}

test('a logged oil change offers a reminder, filled in and ready to save', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await page.clock.install({ time: new Date('2026-12-02T12:00:00') });
	await mockApi(page);
	const created = await mockReminders(page);

	await page.goto('/expenses/new?category=maintenance&returnTo=/expenses');
	await page.getByLabel('Amount *').fill('64.20');
	await page.getByRole('button', { name: /More details/ }).click();
	await page.getByLabel(/Description/).fill('Oil change');
	await page.getByLabel(/Odometer/).fill('46200');
	await page.getByRole('button', { name: 'Save expense' }).click();

	await page.getByRole('button', { name: 'Remind me next time' }).click();

	await expect(page).toHaveURL(/\/reminders\/new\?/);
	await expect(page.getByLabel('Name *')).toHaveValue('Oil change');
	await expect(page.getByLabel('Service interval *')).toHaveValue('5000');
	await expect(page.getByLabel('Last serviced at')).toHaveValue('46200');
	await expect(page.getByLabel('Every')).toHaveValue('6');

	await page.getByRole('button', { name: 'Create reminder' }).click();

	await expect(page).toHaveURL(/\/reminders$/);
	await expect(page.getByText('Oil change')).toBeVisible();
	expect(created).toHaveLength(1);
	expect(created[0]).toMatchObject({
		name: 'Oil change',
		triggerMode: 'both',
		intervalMileage: 5000,
		lastServiceOdometer: 46200,
		frequency: 'custom',
		intervalValue: 6,
		intervalUnit: 'month',
		vehicleIds: [VEHICLE_CAMRY.id],
		startDate: expect.stringContaining('2027-06-02')
	});
});

test('no offer when the car already has a reminder with that name', async ({ page, context }) => {
	await addSessionCookie(context);
	await mockApi(page);
	await page.route('**/api/v1/reminders?*', route =>
		fulfillData(route, [
			{ reminder: { id: 'r0', name: 'Oil change', isActive: true }, vehicleIds: [VEHICLE_CAMRY.id] }
		])
	);
	await page.goto('/expenses/new?category=maintenance&returnTo=/expenses');
	await page.getByLabel('Amount *').fill('64.20');
	await page.getByRole('button', { name: /More details/ }).click();
	await page.getByLabel(/Description/).fill('oil change');
	await page.getByRole('button', { name: 'Save expense' }).click();

	await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Remind me next time' })).toHaveCount(0);
});

test.describe('on a 375px touch screen', () => {
	test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

	test('the car page More menu opens New reminder with the car chosen', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.route('**/api/v1/vehicles/*/stats?*', route => fulfillData(route, {}));
		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}`);
		await page.getByRole('button', { name: 'More actions' }).click();
		await page.getByRole('link', { name: 'New reminder' }).click();

		await expect(page).toHaveURL(/\/reminders\/new\?vehicleId=/);
		await expect(page.getByRole('checkbox', { name: /Daily Driver/ })).toBeChecked();
		await expect(page.getByRole('checkbox', { name: /Civic/ })).not.toBeChecked();
	});

	test('both toast actions are 40px tap targets, with Undo first', async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.goto('/expenses/new?category=maintenance&returnTo=/expenses');
		await page.getByLabel('Amount *').fill('64.20');
		await page.getByRole('button', { name: /More details/ }).click();
		await page.getByLabel(/Description/).fill('Oil change');
		await page.getByRole('button', { name: 'Save expense' }).click();
		const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Saved' });
		await expect(toast.getByRole('button', { name: 'Remind me next time' })).toBeVisible();

		const small = await smallTapTargets(page);
		expect(small.filter(target => /Undo|Remind me/.test(target.name))).toEqual([]);
		const labels = await toast.locator('[data-button]').evaluateAll(buttons =>
			buttons
				.map(b => ({ text: b.textContent, x: b.getBoundingClientRect().x }))
				.sort((a, b) => a.x - b.x)
				.map(b => b.text)
		);
		expect(labels).toEqual(['Undo', 'Remind me next time']);
	});
});
