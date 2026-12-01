import { expect, test } from '@playwright/test';
import {
	addSessionCookie,
	E2E_USER,
	fulfillData,
	mockApi,
	VEHICLE_CAMRY
} from './support/mock-api';

test('the owner shows loan and insurance details to one person on the People tab, then invites', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	const writes: { url: string; body: unknown }[] = [];
	let shown = false;
	await page.route('**/api/v1/shares/vehicle/*', route =>
		fulfillData(route, [
			{
				id: 's1',
				vehicleId: VEHICLE_CAMRY.id,
				ownerId: E2E_USER.id,
				sharedWithId: 'u-sam',
				sharedWithEmail: 'sam@example.com',
				sharedWithName: 'Sam Rivera',
				level: 'viewer',
				status: 'accepted',
				showsFinancials: shown,
				createdAt: '2026-11-01T12:00:00.000Z',
				updatedAt: '2026-11-01T12:00:00.000Z'
			}
		])
	);
	await page.route('**/api/v1/shares/s1/financials', route => {
		const body = route.request().postDataJSON() as { show: boolean };
		writes.push({ url: 'financials', body });
		shown = body.show;
		return fulfillData(route, {
			show: body.show,
			showsFinancials: body.show,
			financialsViaRole: false
		});
	});
	await page.route('**/api/v1/shares', route => {
		writes.push({ url: 'invite', body: route.request().postDataJSON() });
		return fulfillData(route, { id: 's2' }, 201);
	});

	await page.route(`**/api/v1/vehicles/${VEHICLE_CAMRY.id}/people`, route =>
		fulfillData(route, [{ displayName: 'Me', owner: true, you: true, roles: [] }])
	);

	await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=people`);
	const more = page.getByRole('button', { name: 'More for Sam Rivera' });
	const menu = page.getByRole('dialog', { name: 'Actions for Sam Rivera' });
	await expect(page.getByText('Loan and insurance: shown')).toHaveCount(0);
	await more.focus();
	await page.keyboard.press('Enter');
	const show = menu.getByRole('button', { name: 'Show loan and insurance for Sam Rivera' });
	await show.focus();
	await page.keyboard.press('Enter');
	await expect(menu).toHaveCount(0);
	await expect(page.getByText('Loan and insurance: shown', { exact: true })).toBeVisible();
	await expect(more).toBeFocused();
	await more.click();
	await expect(
		menu.getByRole('button', { name: 'Hide loan and insurance for Sam Rivera' })
	).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(menu).toHaveCount(0);

	await page.getByRole('button', { name: 'Share', exact: true }).click();
	await page.getByLabel('Invitee email').fill('kim@example.com');
	await page.getByRole('switch', { name: 'Show loan and insurance details', exact: true }).click();
	await page.getByRole('button', { name: 'Send invitation' }).click();

	await expect
		.poll(() => writes)
		.toEqual([
			{ url: 'financials', body: { show: true } },
			{
				url: 'invite',
				body: {
					vehicleId: VEHICLE_CAMRY.id,
					email: 'kim@example.com',
					level: 'viewer',
					showFinancials: true
				}
			}
		]);
});

test('the owner invites a co-owner by keyboard, and access from a role reads as shown through a role', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	const invites: unknown[] = [];
	await page.route('**/api/v1/shares/vehicle/*', route =>
		fulfillData(route, [
			{
				id: 's1',
				vehicleId: VEHICLE_CAMRY.id,
				ownerId: E2E_USER.id,
				sharedWithId: 'u-sam',
				sharedWithEmail: 'sam@example.com',
				sharedWithName: 'Sam Rivera',
				level: 'editor',
				status: 'accepted',
				showsFinancials: true,
				financialsViaRole: true,
				createdAt: '2026-11-01T12:00:00.000Z',
				updatedAt: '2026-11-01T12:00:00.000Z'
			}
		])
	);
	await page.route('**/api/v1/shares', route => {
		invites.push(route.request().postDataJSON());
		return fulfillData(route, { id: 's2' }, 201);
	});

	await page.route(`**/api/v1/vehicles/${VEHICLE_CAMRY.id}/people`, route =>
		fulfillData(route, [{ displayName: 'Me', owner: true, you: true, roles: [] }])
	);

	await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=people`);
	await expect(page.getByText('Loan and insurance: shown through a role')).toBeVisible();
	await page.getByRole('button', { name: 'More for Sam Rivera' }).click();
	const menu = page.getByRole('dialog', { name: 'Actions for Sam Rivera' });
	await expect(menu.getByRole('button', { name: 'Permissions… for Sam Rivera' })).toBeVisible();
	await expect(menu.getByRole('button', { name: /loan and insurance/ })).toHaveCount(0);
	await page.keyboard.press('Escape');
	await expect(menu).toHaveCount(0);
	await page.getByRole('button', { name: 'Share', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'Share vehicle' });

	await page.getByLabel('Invitee email').fill('kim@example.com');
	await dialog.getByRole('radio', { name: /^Viewer/ }).focus();
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('ArrowDown');
	await expect(dialog.getByRole('radio', { name: /^Co-owner/ })).toBeChecked();
	await expect(dialog.getByText('Co-owners always see loan and insurance details.')).toBeVisible();
	await page.getByRole('button', { name: 'Send invitation' }).click();

	await expect
		.poll(() => invites)
		.toEqual([
			{
				vehicleId: VEHICLE_CAMRY.id,
				email: 'kim@example.com',
				level: 'co_owner',
				showFinancials: false
			}
		]);
});
