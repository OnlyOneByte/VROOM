import { type Page, expect, test } from '@playwright/test';
import {
	POLICY_EXPIRED,
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	fulfillPage,
	mockApi
} from './support/mock-api';

const REMINDER = {
	reminder: {
		id: 'reminder-1',
		userId: VEHICLE_CAMRY.userId,
		name: 'Rotate tires',
		description: null,
		type: 'notification',
		actionMode: 'notify',
		frequency: 'monthly',
		intervalValue: 1,
		intervalUnit: 'month',
		triggerMode: 'time',
		intervalMileage: null,
		lastServiceOdometer: null,
		nextDueOdometer: null,
		startDate: '2026-01-01T12:00:00.000Z',
		endDate: null,
		nextDueDate: '2099-01-01T12:00:00.000Z',
		expenseCategory: null,
		expenseTags: null,
		expenseAmount: null,
		expenseDescription: null,
		expenseSplitConfig: null,
		isActive: true,
		lastTriggeredAt: null,
		createdAt: '2026-01-01T12:00:00.000Z',
		updatedAt: '2026-01-01T12:00:00.000Z'
	},
	vehicleIds: [VEHICLE_CAMRY.id]
};

const READING = {
	id: 'odo-1',
	vehicleId: VEHICLE_CAMRY.id,
	odometer: 42000,
	recordedAt: '2024-03-10T12:00:00.000Z',
	note: 'Before the trip',
	canEdit: true,
	canDelete: true,
	createdAt: '2024-03-10T12:00:00.000Z',
	updatedAt: '2024-03-10T12:00:00.000Z'
};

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

async function leaveAndComeBack(page: Page) {
	await followInAppLink(page, '/vehicles');
	await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
	await page.goBack();
}

test.describe('Edit forms keep unsaved changes on Back', () => {
	test.use({ viewport: { width: 1280, height: 900 } });

	test.beforeEach(async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.goto('/vehicles');
		await expect(page.getByRole('heading', { level: 1, name: 'Garage' })).toBeVisible();
	});

	test('a car', async ({ page }) => {
		await page.route('**/api/v1/financing/vehicles/*/financing**', route =>
			fulfillData(route, null)
		);
		await followInAppLink(page, `/vehicles/${VEHICLE_CAMRY.id}/edit`);
		const nickname = page.locator('#nickname');
		await expect(nickname).toHaveValue(VEHICLE_CAMRY.nickname ?? '');
		await nickname.fill('Blue Camry');
		await leaveAndComeBack(page);
		await expect(page.locator('#nickname')).toHaveValue('Blue Camry');
	});

	test('a reminder', async ({ page }) => {
		await page.route('**/api/v1/reminders', route => fulfillData(route, [REMINDER]));
		await followInAppLink(page, '/reminders/reminder-1/edit');
		const name = page.locator('#reminder-name');
		await expect(name).toHaveValue('Rotate tires');
		await name.fill('Rotate and balance tires');
		await leaveAndComeBack(page);
		await expect(page.locator('#reminder-name')).toHaveValue('Rotate and balance tires');
	});

	test('an insurance policy', async ({ page }) => {
		await page.route('**/api/v1/insurance/policy-expired', route =>
			fulfillData(route, POLICY_EXPIRED)
		);
		await followInAppLink(page, '/insurance/policy-expired/edit');
		const notes = page.locator('#notes');
		await expect(notes).toHaveValue('Switched carriers');
		await notes.fill('Switched carriers in July');
		await leaveAndComeBack(page);
		await expect(page.locator('#notes')).toHaveValue('Switched carriers in July');
	});

	test('an odometer reading', async ({ page }) => {
		await page.route('**/api/v1/odometer/entry/odo-1', route => fulfillData(route, READING));
		await page.route(`**/api/v1/odometer/${VEHICLE_CAMRY.id}?**`, route =>
			fulfillPage(route, [READING])
		);
		await followInAppLink(page, `/vehicles/${VEHICLE_CAMRY.id}/odometer/odo-1/edit`);
		const note = page.locator('#note');
		await expect(note).toHaveValue('Before the trip');
		await note.fill('Before the long trip');
		await leaveAndComeBack(page);
		await expect(page.locator('#note')).toHaveValue('Before the long trip');
	});
});
