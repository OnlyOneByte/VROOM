import { expect, test, type Locator, type Page } from '@playwright/test';
import type { Vehicle } from '#lib/types/index.ts';
import {
	addSessionCookie,
	E2E_USER,
	fulfillData,
	mockApi,
	VEHICLE_CAMRY,
	vehicleRules
} from './support/mock-api';

const SAM = 'u-sam';

function samPerson(denied: boolean) {
	return {
		userId: SAM,
		displayName: 'Sam Rivera',
		owner: false,
		you: false,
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
	await page.route('**/api/v1/shares/vehicle/*', route =>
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

async function openSamPermissions(page: Page) {
	await page.getByRole('button', { name: 'More for Sam Rivera' }).click();
	await page
		.getByRole('dialog', { name: 'Actions for Sam Rivera' })
		.getByRole('button', { name: 'Permissions… for Sam Rivera' })
		.click();
}

async function openSamTrips(page: Page) {
	await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=people`);
	await openSamPermissions(page);
	await page
		.getByRole('dialog', { name: 'Sam Rivera' })
		.getByText('Trips', { exact: true })
		.click();
	return page.getByRole('radiogroup', { name: 'Log trips for Sam Rivera' });
}

test.describe("a car owner's per-person settings", () => {
	test('deny a sharee one permission from the People tab', async ({ page, context }) => {
		await addSessionCookie(context);
		await mockApi(page);
		const { overrideWrites: writes } = await mockSharing(page);
		const trips = await openSamTrips(page);
		await expect(trips.getByRole('radio', { name: 'Role default' })).toBeChecked();

		await trips.getByRole('radio', { name: 'Block' }).focus();
		await page.keyboard.press('Space');

		await expect(page.getByText('Blocked for Sam Rivera')).toBeVisible();
		await expect(trips.getByRole('radio', { name: 'Block' })).toBeChecked();
		await expect(trips.getByRole('radio', { name: 'Block' })).toBeFocused();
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
		await expect(trips.getByRole('radio', { name: 'Role default' })).toBeChecked();
		await expect(trips.getByRole('radio', { name: 'Role default' })).toBeFocused();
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

		await trips.getByRole('radio', { name: 'Block' }).click();
		await page.getByRole('combobox', { name: 'Add a role for Sam Rivera' }).click();
		await page.getByRole('option', { name: 'Helper' }).click();
		await expect(page.getByText('Wait for the last change to save')).toBeVisible();
		expect(sharing.roleWrites).toEqual([]);

		release();
		await expect(page.getByText('Blocked for Sam Rivera')).toBeVisible();
		await page.getByRole('combobox', { name: 'Add a role for Sam Rivera' }).click();
		await page.getByRole('option', { name: 'Helper' }).click();
		await expect
			.poll(() => sharing.roleWrites)
			.toEqual([{ userId: SAM, roleId: 'custom-helper', scopeId: VEHICLE_CAMRY.id }]);
	});

	test('the owner makes a role from the sheet and can give it to the sharee', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await mockApi(page);
		await mockSharing(page);
		type Role = {
			id: string;
			key: string | null;
			name: string;
			builtIn: boolean;
			permissions: string[];
			holders: number;
		};
		const library: Role[] = [
			{
				id: 'builtin_editor',
				key: 'editor',
				name: 'Editor',
				builtIn: true,
				permissions: [],
				holders: 1
			}
		];
		const writes: unknown[] = [];
		await page.route('**/api/v1/roles?scope=vehicle', route => fulfillData(route, library));
		await page.route('**/api/v1/roles', route => {
			writes.push(route.request().postDataJSON());
			const made: Role = {
				id: 'custom-new',
				key: null,
				name: 'New role',
				builtIn: false,
				permissions: [],
				holders: 0
			};
			library.push(made);
			return fulfillData(route, made, 201);
		});
		await page.route('**/api/v1/roles/custom-new/permissions', route => {
			writes.push(route.request().postDataJSON());
			const made = library[1];
			if (made) library[1] = { ...made, permissions: ['vehicle.trip.write'] };
			return fulfillData(route, { permissions: ['vehicle.trip.write'] });
		});
		await page.route(`**/api/v1/vehicles/${VEHICLE_CAMRY.id}/people`, route =>
			fulfillData(route, [
				{
					...samPerson(false),
					userId: E2E_USER.id,
					displayName: 'Me',
					owner: true,
					you: true,
					roles: []
				},
				samPerson(false)
			])
		);

		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=people`);
		await openSamPermissions(page);
		await page.getByRole('button', { name: 'Make or change your roles' }).click();
		await page.getByRole('button', { name: 'New role' }).click();

		const editor = page.getByRole('dialog', { name: 'New role' });
		const trips = editor.getByRole('switch', { name: 'Log trips' });
		await trips.focus();
		await page.keyboard.press('Space');
		await expect(trips).toBeChecked();
		await page.keyboard.press('Escape');

		await page.getByRole('button', { name: 'Back to Sam Rivera' }).click();
		await expect(page.getByRole('button', { name: 'Make or change your roles' })).toBeFocused();
		await page.getByRole('combobox', { name: 'Add a role for Sam Rivera' }).click();
		await expect(page.getByRole('option', { name: 'New role' })).toBeVisible();
		expect(writes).toEqual([
			{ scope: 'vehicle', name: 'New role' },
			{ permissions: ['vehicle.trip.write'] }
		]);
	});

	test('the sharee no longer sees trip logging once it is denied', async ({ page, context }) => {
		await addSessionCookie(context);
		const shared = (writesTrips: boolean): Vehicle => ({
			...VEHICLE_CAMRY,
			userId: 'someone-else',
			sharedAccess: { level: 'editor', sharedBy: 'Alex' },
			rules: vehicleRules('vehicle.trip.read', ...(writesTrips ? ['vehicle.trip.write'] : []))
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

	for (const [os, app] of [
		['light', 'light'],
		['light', 'dark'],
		['dark', 'dark']
	] as const) {
		test(`in forced colors (${os} system, ${app} app), state and edges stay visible`, async ({
			page,
			context
		}) => {
			const css = (target: Locator, prop: string) =>
				target.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
			const system = (colour: string) =>
				page.evaluate(c => {
					const probe = document.createElement('div');
					probe.style.cssText = `forced-color-adjust:none;background-color:${c}`;
					document.body.append(probe);
					const value = getComputedStyle(probe).backgroundColor;
					probe.remove();
					return value;
				}, colour);
			await page.emulateMedia({ forcedColors: 'active', colorScheme: os });
			await context.addInitScript(
				mode => localStorage.setItem('vroom-theme-preference', mode),
				app
			);
			await addSessionCookie(context);
			await mockApi(page);
			await mockSharing(page);

			await page.goto(`/vehicles/${VEHICLE_CAMRY.id}`);
			await page.getByRole('button', { name: 'Share', exact: true }).click();
			const share = page.getByRole('dialog').first();
			expect(await css(share, 'border-top-width')).toBe('1px');
			const send = share.getByRole('button', { name: 'Send invitation' });
			expect(await css(send, 'border-top-width')).toBe('1px');

			const financials = share.getByRole('switch', { name: 'Show loan and insurance details' });
			const thumb = financials.locator('[data-slot="switch-thumb"]');
			expect(await css(financials, 'background-color')).toBe(await system('Canvas'));
			expect(await css(thumb, 'background-color')).toBe(await system('CanvasText'));
			await financials.click();
			await expect(financials).toBeChecked();
			const highlight = await system('Highlight');
			await expect.poll(() => css(financials, 'background-color')).toBe(highlight);
			const highlightText = await system('HighlightText');
			await expect.poll(() => css(thumb, 'background-color')).toBe(highlightText);

			await page.keyboard.press('Shift+Tab');
			await page.keyboard.press('Tab');
			await expect(financials).toBeFocused();
			expect(await css(financials, 'outline-style')).toBe('solid');
			await expect.poll(() => css(financials, 'outline-color')).toBe(highlight);
			await page.keyboard.press('Tab');
			await expect(send).toBeFocused();
			expect(await css(send, 'outline-style')).toBe('solid');
			expect(await css(send, 'outline-width')).toBe('2px');

			const trips = await openSamTrips(page);
			const sheet = page.getByRole('dialog', { name: 'Sam Rivera' });
			expect(await css(sheet, 'border-top-width')).toBe('1px');
			const radio = (name: string) => trips.getByRole('radio', { name });
			expect(await css(radio('Role default'), 'outline-style')).toBe('solid');
			expect(await css(radio('Block'), 'outline-style')).toBe('none');

			await radio('Role default').focus();
			await page.keyboard.press('Shift+Tab');
			await page.keyboard.press('Tab');
			await expect(radio('Role default')).toBeFocused();
			await expect.poll(() => css(radio('Role default'), 'outline-style')).toBe('double');
		});
	}
});
