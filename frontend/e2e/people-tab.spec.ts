import { expect, test } from '@playwright/test';
import type { Vehicle } from '#lib/types/index.ts';
import {
	addSessionCookie,
	fulfillData,
	mockApi,
	VEHICLE_CAMRY,
	vehicleRules
} from './support/mock-api';

const CAPABILITIES = {
	permissions: [
		{ id: 'vehicle.read', label: 'See the vehicle', scope: 'vehicle', grantable: true },
		{
			id: 'vehicle.expense.write',
			label: 'Add and edit expenses',
			scope: 'vehicle',
			grantable: true
		}
	],
	roles: [
		{ key: 'viewer', name: 'Viewer', scope: 'vehicle', permissions: ['vehicle.read'] },
		{
			key: 'editor',
			name: 'Editor',
			scope: 'vehicle',
			permissions: ['vehicle.read', 'vehicle.expense.write']
		},
		{
			key: 'co_owner',
			name: 'Co-owner',
			scope: 'vehicle',
			permissions: ['vehicle.read', 'vehicle.expense.write']
		}
	]
};

const PEOPLE = [
	{ displayName: 'Alex Owner', owner: true, you: false, roles: [] },
	{ displayName: 'Sam Rivera', owner: false, you: true, roles: [{ name: 'Viewer' }] }
];

test('the owner sees invitations with their expiry and what each role can do', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	await page.route('**/api/v1/auth/capabilities', route => fulfillData(route, CAPABILITIES));
	await page.route('**/api/v1/vehicles/*/people', route => fulfillData(route, PEOPLE));
	await page.route('**/api/v1/shares/vehicle/*', route =>
		fulfillData(route, [
			{
				id: 's-pending',
				vehicleId: VEHICLE_CAMRY.id,
				sharedWithId: null,
				sharedWithEmail: 'kim@example.com',
				sharedWithName: null,
				level: 'editor',
				status: 'pending',
				expiresAt: '2099-12-07T12:00:00.000Z',
				createdAt: '2026-11-30T12:00:00.000Z',
				updatedAt: '2026-11-30T12:00:00.000Z'
			}
		])
	);

	await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=people`);
	const people = page.getByRole('tabpanel', { name: 'People' });
	await expect(people.getByText('kim@example.com', { exact: true })).toBeVisible();
	await expect(people.getByText(/Pending · expires/)).toBeVisible();
	await expect(people.getByRole('button', { name: 'Leave this car' })).toHaveCount(0);

	await people.getByRole('button', { name: 'What each role can do' }).click();
	const row = people.getByRole('row', { name: /Add and edit expenses/ });
	await expect(row.getByRole('cell')).toHaveText(['No', 'Yes', 'Yes']);
});

test('a member sees who has access and can leave the car', async ({ page, context }) => {
	await addSessionCookie(context);
	const shared = {
		...VEHICLE_CAMRY,
		rules: vehicleRules('vehicle.expense.read'),
		sharedAccess: { level: 'viewer', sharedBy: 'Alex Owner', shareId: 's-me' }
	} satisfies Vehicle;
	await mockApi(page, { vehicles: [shared] });
	await page.route('**/api/v1/auth/capabilities', route => fulfillData(route, CAPABILITIES));
	await page.route('**/api/v1/vehicles/*/people', route => fulfillData(route, PEOPLE));
	const declined: string[] = [];
	await page.route('**/api/v1/shares/*/decline', route => {
		declined.push(new URL(route.request().url()).pathname);
		return fulfillData(route, null);
	});

	await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=people`);
	const people = page.getByRole('tabpanel', { name: 'People' });
	await expect(people.getByText('Sam Rivera (you)')).toBeVisible();
	await expect(people.getByText('Alex Owner', { exact: true })).toBeVisible();
	await expect(people.getByRole('button', { name: 'Share' })).toHaveCount(0);

	await people.getByRole('button', { name: 'Leave this car' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Leave' }).click();

	await expect.poll(() => declined).toEqual(['/api/v1/shares/s-me/decline']);
	await expect(page).toHaveURL(/\/vehicles$/);
});
