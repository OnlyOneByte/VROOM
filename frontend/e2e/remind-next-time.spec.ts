import { expect, test, type Page } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi, VEHICLE_CAMRY } from './support/mock-api';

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
		vehicleIds: [VEHICLE_CAMRY.id]
	});
});
