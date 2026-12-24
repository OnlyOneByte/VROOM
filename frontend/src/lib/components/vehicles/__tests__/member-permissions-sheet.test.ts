import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { VehiclePerson } from '#lib/services/permission-api.ts';
import { appStore } from '#lib/stores/app.svelte.ts';

const api = vi.hoisted(() => ({
	people: vi.fn<(vehicleId: string) => Promise<VehiclePerson[]>>(),
	setOverride: vi.fn(() => Promise.resolve()),
	clearOverride: vi.fn(() => Promise.resolve()),
	addRole: vi.fn(() => Promise.resolve()),
	removeRole: vi.fn(() => Promise.resolve()),
	vehicleRoles: vi.fn(() =>
		Promise.resolve([
			{ id: 'builtin_editor', key: 'editor', name: 'Editor', builtIn: true, permissions: [] },
			{ id: 'custom-weekend', key: null, name: 'Weekend driver', builtIn: false, permissions: [] }
		])
	),
	roles: vi.fn(() =>
		Promise.resolve([
			{
				id: 'custom-weekend',
				key: null,
				name: 'Weekend driver',
				builtIn: false,
				permissions: ['vehicle.trip.write'],
				holders: 2
			}
		])
	)
}));

vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'u-me' } } }));

vi.mock('#lib/services/permission-api.ts', () => ({
	permissionApi: {
		people: (id: string) => api.people(id),
		descriptors: () =>
			Promise.resolve([
				{ id: 'vehicle.trip.write', label: 'Log trips', scope: 'vehicle', grantable: true },
				{
					id: 'vehicle.financing.read',
					label: 'See loan and insurance',
					scope: 'vehicle',
					grantable: true,
					sensitive: true
				},
				{ id: 'vehicle.delete', label: 'Delete the car', scope: 'vehicle', grantable: false },
				{ id: 'server.users.read', label: 'See users', scope: 'server', grantable: true }
			]),
		vehicleRoles: api.vehicleRoles,
		roles: api.roles,
		setOverride: api.setOverride,
		clearOverride: api.clearOverride,
		addRole: api.addRole,
		removeRole: api.removeRole
	}
}));

const MemberPermissionsSheet = (await import('../MemberPermissionsSheet.svelte')).default;
await import('#lib/components/settings/roles/RoleLibrary.svelte');

const sam = (over: Partial<VehiclePerson> = {}): VehiclePerson => ({
	userId: 'u-sam',
	displayName: 'Sam',
	owner: false,
	you: false,
	roles: [{ id: 'builtin_editor', key: 'editor', name: 'Editor', builtIn: true }],
	overrides: [],
	permissions: [{ permission: 'vehicle.trip.write', via: 'role', roleIds: ['builtin_editor'] }],
	...over
});

function open() {
	render(MemberPermissionsSheet, {
		props: {
			open: true,
			vehicleId: 'v1',
			vehicleName: 'Daily Driver',
			userId: 'u-sam',
			name: 'Sam'
		}
	});
}

async function pickRole(name: string) {
	await fireEvent.click(screen.getByRole('combobox', { name: 'Add a role for Sam' }));
	await fireEvent.pointerUp(await screen.findByRole('option', { name }));
}

const rowFor = async (label: string) =>
	(await screen.findByText(label)).closest('li') as HTMLElement;

beforeEach(() => {
	api.people.mockReset().mockResolvedValue([sam()]);
	api.setOverride.mockClear();
	api.clearOverride.mockClear();
	api.addRole.mockClear();
});
afterEach(cleanup);

describe('per-person permissions on a shared car', () => {
	test('groups grantable car permissions by area, sensitive areas first and open', async () => {
		open();

		await screen.findByText('Log trips');
		const areas = [...document.querySelectorAll('details')];
		expect(areas.map(a => a.querySelector('summary span')?.textContent)).toEqual(['Loan', 'Trips']);
		expect(areas.map(a => a.open)).toEqual([true, false]);
		expect(screen.queryByText('Delete the car')).toBeNull();
		expect(screen.queryByText('See users')).toBeNull();
		const trips = await rowFor('Log trips');
		expect([...trips.querySelectorAll('p')].map(p => p.textContent)).toEqual([
			'Log trips',
			'On from Editor'
		]);
		expect(within(trips).queryByText('On')).toBeNull();
		const loan = await rowFor('See loan and insurance');
		expect([...loan.querySelectorAll('p')].map(p => p.textContent)).toEqual([
			'See loan and insurance',
			'Off'
		]);
		expect(screen.getByText('Only the owner can transfer or delete the car.')).toBeInTheDocument();
		expect(
			screen.getByText('Change Viewer, Editor or Co-owner with the access level on the People tab.')
		).toBeInTheDocument();
	});

	test('the description names the level, and the options are Role default, Allow and Block in that order', async () => {
		open();

		const sheet = await screen.findByRole('dialog', { name: 'Sam' });
		await screen.findByText('Log trips');
		expect(sheet).toHaveAccessibleDescription(
			'Sam is an Editor on Daily Driver. Change a single permission below to give Sam more or less than Editors get.'
		);
		expect(within(sheet).getByText('Editor', { selector: 'strong' })).toBeInTheDocument();
		const group = screen.getByRole('radiogroup', { name: 'Log trips for Sam' });
		expect(
			within(group)
				.getAllByRole('radio')
				.map(o => o.textContent?.trim())
		).toEqual(['Role default', 'Allow', 'Block']);
	});

	test('a viewer is "a Viewer", and someone without a share role is described by their roles', async () => {
		api.people.mockResolvedValueOnce([
			sam({ roles: [{ id: 'builtin_viewer', key: 'viewer', name: 'Viewer', builtIn: true }] })
		]);
		const first = render(MemberPermissionsSheet, {
			props: {
				open: true,
				vehicleId: 'v1',
				vehicleName: 'Daily Driver',
				userId: 'u-sam',
				name: 'Sam'
			}
		});
		await screen.findByText('Log trips');
		expect(screen.getByRole('dialog', { name: 'Sam' })).toHaveAccessibleDescription(
			'Sam is a Viewer on Daily Driver. Change a single permission below to give Sam more or less than Viewers get.'
		);
		first.unmount();

		api.people.mockResolvedValueOnce([
			sam({ roles: [{ id: 'custom-weekend', key: null, name: 'Weekend driver', builtIn: false }] })
		]);
		open();
		await screen.findByText('Log trips');
		expect(screen.getByRole('dialog', { name: 'Sam' })).toHaveAccessibleDescription(
			'On Daily Driver. Change a single permission below to give Sam more or less than their roles do.'
		);
	});

	test('with a custom role on top of the level, the description names it and compares with their roles', async () => {
		api.people.mockResolvedValueOnce([
			sam({
				roles: [
					{ id: 'builtin_editor', key: 'editor', name: 'Editor', builtIn: true },
					{ id: 'custom-weekend', key: null, name: 'Weekend driver', builtIn: false }
				]
			})
		]);
		open();
		await screen.findByText('Log trips');
		expect(screen.getByRole('dialog', { name: 'Sam' })).toHaveAccessibleDescription(
			'Sam is an Editor on Daily Driver, with the Weekend driver role too. Change a single permission below to give Sam more or less than their roles do.'
		);
	});

	test("each row's result line describes its choice, so the new result is read after a change", async () => {
		open();

		const group = await screen.findByRole('radiogroup', { name: 'Log trips for Sam' });
		expect(group).toHaveAccessibleDescription('On from Editor');
		const result = document.getElementById('result-vehicle.trip.write');
		expect(result).toHaveAttribute('aria-live', 'polite');

		api.people.mockResolvedValue([
			sam({ overrides: [{ permission: 'vehicle.trip.write', effect: 'deny' }], permissions: [] })
		]);
		await fireEvent.click(within(group).getByRole('radio', { name: 'Block' }));

		await vi.waitFor(() => expect(group).toHaveAccessibleDescription('Blocked for Sam'));
		expect(document.getElementById('result-vehicle.trip.write')).toBe(result);
	});

	test('an area counts how many of its permissions are changed for this person', async () => {
		api.people.mockResolvedValue([
			sam({ overrides: [{ permission: 'vehicle.trip.write', effect: 'deny' }], permissions: [] })
		]);
		open();

		const trips = (await rowFor('Log trips')).closest('details') as HTMLElement;
		expect(trips.querySelector('summary')).toHaveTextContent('Trips 1 changed');
		const loan = (await rowFor('See loan and insurance')).closest('details') as HTMLElement;
		expect(loan.querySelector('summary')).not.toHaveTextContent('changed');
	});

	test('while a change is saving, every control waits, so a second click sends nothing', async () => {
		let finish = () => {};
		api.setOverride.mockImplementationOnce(() => new Promise<void>(resolve => (finish = resolve)));
		open();

		const group = await screen.findByRole('radiogroup', { name: 'Log trips for Sam' });
		const deny = within(group).getByRole('radio', { name: 'Block' });
		await fireEvent.click(deny);
		deny.focus();
		await fireEvent.click(within(group).getByRole('radio', { name: 'Allow' }));
		await fireEvent.click(
			within(screen.getByRole('radiogroup', { name: 'See loan and insurance for Sam' })).getByRole(
				'radio',
				{ name: 'Block' }
			)
		);

		expect(api.setOverride).toHaveBeenCalledTimes(1);
		expect(group).toHaveAttribute('aria-readonly', 'true');
		expect(within(group).getByRole('radio', { name: 'Block' })).not.toBeDisabled();
		expect(document.activeElement).toBe(deny);
		finish();
		await vi.waitFor(() => expect(group).not.toHaveAttribute('aria-readonly'));
		expect(document.activeElement).toBe(within(group).getByRole('radio', { name: 'Block' }));
	});

	test('each row is a labelled three-way radio group a keyboard can reach', async () => {
		open();

		const group = await screen.findByRole('radiogroup', { name: 'Log trips for Sam' });
		const options = within(group).getAllByRole('radio');
		expect(options.map(o => o.textContent?.trim())).toEqual(['Role default', 'Allow', 'Block']);
		expect(within(group).getByRole('radio', { name: 'Role default' })).toHaveAttribute(
			'aria-checked',
			'true'
		);
	});

	test('choosing Block saves an override and the row then reads blocked', async () => {
		open();
		api.people.mockResolvedValue([
			sam({ overrides: [{ permission: 'vehicle.trip.write', effect: 'deny' }], permissions: [] })
		]);

		const group = await screen.findByRole('radiogroup', { name: 'Log trips for Sam' });
		await fireEvent.click(within(group).getByRole('radio', { name: 'Block' }));

		expect(api.setOverride).toHaveBeenCalledWith('v1', 'u-sam', 'vehicle.trip.write', 'deny');
		const trips = await rowFor('Log trips');
		await vi.waitFor(() => expect(trips).toHaveTextContent('Blocked for Sam'));
		expect([...trips.querySelectorAll('p')].map(p => p.textContent)).toEqual([
			'Log trips',
			'Blocked for Sam'
		]);
		expect(within(trips).getByRole('radio', { name: 'Block' })).toHaveAttribute(
			'aria-checked',
			'true'
		);
	});

	test('choosing Role default removes the override and the area stays open around it', async () => {
		api.people.mockResolvedValueOnce([
			sam({ overrides: [{ permission: 'vehicle.trip.write', effect: 'deny' }], permissions: [] })
		]);
		open();

		const group = await screen.findByRole('radiogroup', { name: 'Log trips for Sam' });
		const trips = group.closest('details') as HTMLDetailsElement;
		expect(trips.open).toBe(true);
		await fireEvent.click(within(group).getByRole('radio', { name: 'Role default' }));

		expect(api.clearOverride).toHaveBeenCalledWith('v1', 'u-sam', 'vehicle.trip.write');
		await vi.waitFor(() => expect(trips).toHaveTextContent('On from Editor'));
		expect(trips.open).toBe(true);
	});

	test('the share role chip has no remove button; a custom role does', async () => {
		api.people.mockResolvedValue([
			sam({
				roles: [
					{ id: 'builtin_editor', key: 'editor', name: 'Editor', builtIn: true },
					{ id: 'custom-weekend', key: null, name: 'Weekend driver', builtIn: false }
				]
			})
		]);
		open();

		await screen.findByRole('button', { name: 'Remove the Weekend driver role' });
		expect(screen.queryByRole('button', { name: 'Remove the Editor role' })).toBeNull();
	});

	test('a co-owner chip has no remove button either, and Co-owner is not offered as a role', async () => {
		api.vehicleRoles.mockResolvedValueOnce([
			{ id: 'builtin_co_owner', key: 'co_owner', name: 'Co-owner', builtIn: true, permissions: [] },
			{ id: 'custom-weekend', key: null, name: 'Weekend driver', builtIn: false, permissions: [] }
		]);
		api.people.mockResolvedValue([
			sam({ roles: [{ id: 'builtin_co_owner', key: 'co_owner', name: 'Co-owner', builtIn: true }] })
		]);
		open();

		const roles = (await screen.findByRole('heading', { name: 'Roles' })).closest(
			'section'
		) as HTMLElement;
		expect(within(roles).getByText('Co-owner')).toBeInTheDocument();
		expect(within(roles).queryByText('Co-owner', { selector: '[data-slot="badge"]' })).toBeNull();
		expect(screen.getByText('Co-owner', { selector: 'strong' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Remove the Co-owner role' })).toBeNull();
		await fireEvent.click(screen.getByRole('combobox', { name: 'Add a role for Sam' }));
		expect(screen.queryByRole('option', { name: 'Co-owner' })).toBeNull();
		expect(await screen.findByRole('option', { name: 'Weekend driver' })).toBeInTheDocument();
	});

	test('a role picked while a change saves is refused out loud, then can be picked again', async () => {
		const notify = vi.spyOn(appStore, 'addNotification');
		let finish = () => {};
		api.setOverride.mockImplementationOnce(() => new Promise<void>(resolve => (finish = resolve)));
		open();

		const group = await screen.findByRole('radiogroup', { name: 'Log trips for Sam' });
		await fireEvent.click(within(group).getByRole('radio', { name: 'Block' }));
		await pickRole('Weekend driver');

		expect(api.addRole).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'info', message: expect.stringContaining('Wait for') })
		);
		finish();
		await vi.waitFor(() => expect(group).not.toHaveAttribute('aria-readonly'));
		await pickRole('Weekend driver');
		expect(api.addRole).toHaveBeenCalledWith('v1', 'u-sam', 'custom-weekend');
	});

	test('adding the last role left moves focus to the Roles heading, not the page', async () => {
		open();
		const weekend = { id: 'custom-weekend', key: null, name: 'Weekend driver', builtIn: false };
		await screen.findByRole('radiogroup', { name: 'Log trips for Sam' });
		api.people.mockResolvedValue([sam({ roles: [...sam().roles, weekend] })]);

		await pickRole('Weekend driver');

		await screen.findByRole('button', { name: 'Remove the Weekend driver role' });
		expect(screen.queryByRole('combobox', { name: 'Add a role for Sam' })).toBeNull();
		const heading = screen.getByRole('heading', { name: 'Roles' });
		await vi.waitFor(() => expect(document.activeElement).toBe(heading));
		expect(heading).toHaveClass('focus-visible:ring-[3px]');
	});

	test('only the car owner gets a way into their own roles, not a co-owner', async () => {
		api.people.mockResolvedValue([
			{ ...sam(), userId: 'u-owner', displayName: 'Alex', owner: true, roles: [] },
			{ ...sam(), userId: 'u-me', displayName: 'Me', roles: [] },
			sam()
		]);
		open();
		await screen.findByRole('radiogroup', { name: 'Log trips for Sam' });
		expect(screen.queryByRole('button', { name: 'Make or change your roles' })).toBeNull();
	});

	test('the owner opens their roles from the sheet and comes back to the same person', async () => {
		api.people.mockResolvedValue([
			sam(),
			{ ...sam(), userId: 'u-me', displayName: 'Me', owner: true, roles: [] }
		]);
		open();

		const entry = await screen.findByRole('button', { name: 'Make or change your roles' });
		await fireEvent.click(entry);

		const heading = await screen.findByRole('heading', { name: 'Your roles' });
		await vi.waitFor(() => expect(document.activeElement).toBe(heading));
		const role = await screen.findByRole('button', { name: /^Weekend driver/ });
		expect(role).toHaveTextContent('2 people');
		expect(screen.queryByRole('radiogroup', { name: 'Log trips for Sam' })).toBeNull();

		api.vehicleRoles.mockClear();
		await fireEvent.click(screen.getByRole('button', { name: 'Back to Sam' }));
		await screen.findByRole('radiogroup', { name: 'Log trips for Sam' });
		expect(api.vehicleRoles).toHaveBeenCalledTimes(1);
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole('button', { name: 'Make or change your roles' })
			)
		);
	});

	test('on a slow reload, Back moves focus at once and Add role waits for the new list', async () => {
		api.people.mockResolvedValue([
			sam(),
			{ ...sam(), userId: 'u-me', displayName: 'Me', owner: true, roles: [] }
		]);
		open();
		await fireEvent.click(await screen.findByRole('button', { name: 'Make or change your roles' }));
		await screen.findByRole('heading', { name: 'Your roles' });

		let finish: () => void = () => {};
		api.vehicleRoles.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					finish = () =>
						resolve([
							{
								id: 'builtin_editor',
								key: 'editor',
								name: 'Editor',
								builtIn: true,
								permissions: []
							},
							{ id: 'custom-new', key: null, name: 'Night shift', builtIn: false, permissions: [] }
						]);
				})
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Back to Sam' }));

		await vi.waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole('button', { name: 'Make or change your roles' })
			)
		);
		const statuses = () => screen.getAllByRole('status').map(s => s.textContent);
		expect(statuses()).toContain('Loading roles');
		expect(screen.queryByRole('combobox', { name: 'Add a role for Sam' })).toBeNull();

		finish();
		await screen.findByRole('combobox', { name: 'Add a role for Sam' });
		expect(statuses()).not.toContain('Loading roles');
		await pickRole('Night shift');
		expect(api.addRole).toHaveBeenCalledWith('v1', 'u-sam', 'custom-new');
		expect(screen.queryByText('Loading roles…')).toBeNull();
	});

	test('a second Back during a slow reload keeps the newer list, not the late older one', async () => {
		api.people.mockResolvedValue([
			sam(),
			{ ...sam(), userId: 'u-me', displayName: 'Me', owner: true, roles: [] }
		]);
		open();
		const editor = {
			id: 'builtin_editor',
			key: 'editor',
			name: 'Editor',
			builtIn: true,
			permissions: []
		};
		let finishOld: () => void = () => {};
		api.vehicleRoles.mockImplementationOnce(
			() => new Promise(resolve => (finishOld = () => resolve([editor])))
		);
		await fireEvent.click(await screen.findByRole('button', { name: 'Make or change your roles' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Back to Sam' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Make or change your roles' }));
		api.vehicleRoles.mockResolvedValueOnce([
			editor,
			{ id: 'custom-new', key: null, name: 'Night shift', builtIn: false, permissions: [] }
		]);
		await fireEvent.click(await screen.findByRole('button', { name: 'Back to Sam' }));
		await screen.findByRole('combobox', { name: 'Add a role for Sam' });

		finishOld();
		await new Promise(r => setTimeout(r, 0));
		await pickRole('Night shift');
		expect(api.addRole).toHaveBeenCalledWith('v1', 'u-sam', 'custom-new');
	});
});
