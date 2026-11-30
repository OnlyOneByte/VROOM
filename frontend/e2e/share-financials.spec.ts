import { expect, test } from '@playwright/test';
import {
	addSessionCookie,
	E2E_USER,
	fulfillData,
	mockApi,
	VEHICLE_CAMRY
} from './support/mock-api';

test('the owner shows loan and insurance details to one person from the Share dialog', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	const writes: { url: string; body: unknown }[] = [];
	let shown = false;
	await page.route('**/api/v1/shares/granted', route =>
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
		return fulfillData(route, body);
	});
	await page.route('**/api/v1/shares', route => {
		writes.push({ url: 'invite', body: route.request().postDataJSON() });
		return fulfillData(route, { id: 's2' }, 201);
	});

	await page.goto(`/vehicles/${VEHICLE_CAMRY.id}`);
	await page.getByRole('button', { name: 'Share', exact: true }).click();
	const sam = page.getByRole('switch', { name: 'Show loan and insurance details to Sam Rivera' });
	await expect(sam).not.toBeChecked();
	await sam.focus();
	await page.keyboard.press('Space');
	await expect(sam).toBeChecked();
	await expect(sam).toBeFocused();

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
