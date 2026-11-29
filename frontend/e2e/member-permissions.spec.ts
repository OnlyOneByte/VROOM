import { expect, test, type Page } from '@playwright/test';
import {
	addSessionCookie,
	E2E_USER,
	fulfillData,
	mockApi,
	VEHICLE_CAMRY
} from './support/mock-api';

const SAM = 'u-sam';

function samPerson(denied: boolean) {
	return {
		userId: SAM,
		displayName: 'Sam Rivera',
		owner: false,
		roles: [{ id: 'builtin_editor', key: 'editor', name: 'Editor', builtIn: true }],
		overrides: denied ? [{ permission: 'vehicle.trip.write', effect: 'deny' }] : [],
		permissions: denied
			? []
			: [{ permission: 'vehicle.trip.write', via: 'role', roleIds: ['builtin_editor'] }]
	};
}

async function mockSharing(page: Page) {
	let denied = false;
	let gate: Promise<void> = Promise.resolve();
	const overrideWrites: unknown[] = [];
	const roleWrites: unknown[] = [];
	await page.route('**/api/v1/shares/granted', route =>
		fulfillData(route, [
			{
				id: 's1',
				vehicleId: VEHICLE_CAMRY.id,
				ownerId: E2E_USER.id,
				sharedWithId: SAM,
				sharedWithEmail: 'sam@example.com',
				sharedWithName: 'Sam Rivera',
				level: 'editor',
				status: 'accepted',
				createdAt: '2026-11-01T12:00:00.000Z',
				updatedAt: '2026-11-01T12:00:00.000Z'
			}
		])
	);
	await page.route('**/api/v1/auth/capabilities', route =>
		fulfillData(route, {
			permissions: [
				{ id: 'vehicle.trip.write', label: 'Log trips', scope: 'vehicle', grantable: true }
			],
			roles: [],
			rules: []
		})
	);
	await page.route('**/api/v1/roles?scope=vehicle', route =>
		fulfillData(route, [
			{ id: 'builtin_editor', key: 'editor', name: 'Editor', builtIn: true, permissions: [] },
			{ id: 'custom-helper', key: null, name: 'Helper', builtIn: false, permissions: [] }
		])
	);
	await page.route(`**/api/v1/vehicles/${VEHICLE_CAMRY.id}/people`, route =>
		fulfillData(route, [samPerson(denied)])
	);
	await page.route('**/api/v1/overrides**', async route => {
		await gate;
		const request = route.request();
		const deleting = request.method() === 'DELETE';
		overrideWrites.push(deleting ? { method: 'DELETE' } : request.postDataJSON());
		denied = !deleting;
		return fulfillData(route, { id: 'po-1' });
	});
	await page.route('**/api/v1/role-assignments', route => {
		roleWrites.push(route.request().postDataJSON());
		return fulfillData(route, { id: 'ra-1' });
	});
	return {
		overrideWrites,
		roleWrites,
		hold() {
			let release = () => {};
			gate = new Promise<void>(resolve => (release = resolve));
			return release;
		}
	};
}

async function openSamTrips(page: Page) {
	await page.goto(`/vehicles/${VEHICLE_CAMRY.id}`);
	await page.getByRole('button', { name: 'Share', exact: true }).click();
	await page.getByRole('button', { name: 'Permissions for Sam Rivera' }).click();
	await page
		.getByRole('dialog', { name: 'Sam Rivera' })
		.getByText('Trips', { exact: true })
		.click();
	return page.getByRole('radiogroup', { name: 'Log trips for Sam Rivera' });
}

test.describe("a car owner's per-person settings", () => {
	test('deny a sharee one permission from the Share dialog', async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		const { overrideWrites: writes } = await mockSharing(page);
		const trips = await openSamTrips(page);
		await expect(trips.getByRole('radio', { name: 'Default' })).toBeChecked();

		await trips.getByRole('radio', { name: 'Deny' }).focus();
		await page.keyboard.press('Space');

		await expect(page.getByText('Denied just for Sam Rivera')).toBeVisible();
		await expect(trips.getByRole('radio', { name: 'Deny' })).toBeChecked();
		await expect(trips.getByRole('radio', { name: 'Deny' })).toBeFocused();
		expect(writes).toEqual([
			{
				userId: SAM,
				scope: 'vehicle',
				scopeId: VEHICLE_CAMRY.id,
				permission: 'vehicle.trip.write',
				effect: 'deny'
			}
		]);

		await page.keyboard.press('ArrowRight');

		await expect(page.getByText('On from Editor')).toBeVisible();
		await expect(trips.getByRole('radio', { name: 'Default' })).toBeChecked();
		await expect(trips.getByRole('radio', { name: 'Default' })).toBeFocused();
		expect(writes.at(-1)).toEqual({ method: 'DELETE' });
	});

	test('a role picked while a change saves is refused out loud and can be picked again', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await mockApi(page);
		const sharing = await mockSharing(page);
		const trips = await openSamTrips(page);
		const release = sharing.hold();

		await trips.getByRole('radio', { name: 'Deny' }).click();
		await page.getByRole('combobox', { name: 'Add a role for Sam Rivera' }).click();
		await page.getByRole('option', { name: 'Helper' }).click();
		await expect(page.getByText('Wait for the last change to save')).toBeVisible();
		expect(sharing.roleWrites).toEqual([]);

		release();
		await expect(page.getByText('Denied just for Sam Rivera')).toBeVisible();
		await page.getByRole('combobox', { name: 'Add a role for Sam Rivera' }).click();
		await page.getByRole('option', { name: 'Helper' }).click();
		await expect
			.poll(() => sharing.roleWrites)
			.toEqual([{ userId: SAM, roleId: 'custom-helper', scopeId: VEHICLE_CAMRY.id }]);
	});

	test('the sharee no longer sees trip logging once it is denied', async ({ page, context }) => {
		await addSessionCookie(context);
		const shared = (writesTrips: boolean) => ({
			...VEHICLE_CAMRY,
			userId: 'someone-else',
			sharedAccess: { level: 'editor', sharedBy: 'Alex', seesFinancials: false, writesTrips }
		});

		await mockApi(page, { vehicles: [shared(true)] });
		await page.goto('/trips');
		await expect(page.getByRole('button', { name: 'Log trip' })).toBeVisible();

		await page.unrouteAll({ behavior: 'ignoreErrors' });
		await mockApi(page, { vehicles: [shared(false)] });
		await page.goto('/trips');
		await expect(page.getByRole('heading', { level: 1, name: 'Trips' })).toBeVisible();
		await expect(page.getByRole('button', { name: 'Log trip' })).toHaveCount(0);
	});
});
