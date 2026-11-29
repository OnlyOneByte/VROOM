import { describe, expect, test } from 'vitest';
import type { PermissionDescriptor, VehiclePerson } from '#lib/services/permission-api.ts';
import { explainer } from '../permission-explain';

const d = (id: string, label: string, implies: string[] = []): PermissionDescriptor => ({
	id,
	label,
	scope: 'vehicle',
	grantable: true,
	implies
});

const explain = explainer([
	d('vehicle.expense.read', 'See expenses'),
	d('vehicle.expense.write', 'Add and edit expenses', ['vehicle.expense.read']),
	d('vehicle.expense.delete', 'Delete any expense', ['vehicle.expense.read']),
	d('vehicle.expense.delete_own', 'Delete their own expenses', ['vehicle.expense.read'])
]);

const editor = (over: Partial<VehiclePerson>): VehiclePerson => ({
	userId: 'u',
	displayName: 'Sam',
	owner: false,
	roles: [{ id: 'r-editor', key: 'editor', name: 'Editor', builtIn: true }],
	overrides: [],
	permissions: [],
	...over
});

describe('why a permission is on or off for a person', () => {
	test('a deny on a read turns off everything that needs it, and says which deny', () => {
		const sam = editor({ overrides: [{ permission: 'vehicle.expense.read', effect: 'deny' }] });

		expect(explain(sam, 'vehicle.expense.read', 'Sam')).toEqual({
			on: false,
			detail: 'Denied just for Sam'
		});
		expect(explain(sam, 'vehicle.expense.write', 'Sam')).toEqual({
			on: false,
			detail: 'Off: "See expenses" is denied'
		});
	});

	test('a deny on delete also turns off deleting their own', () => {
		const sam = editor({ overrides: [{ permission: 'vehicle.expense.delete', effect: 'deny' }] });

		expect(explain(sam, 'vehicle.expense.delete_own', 'Sam').detail).toBe(
			'Off: "Delete any expense" is denied'
		);
		expect(explain(sam, 'vehicle.expense.read', 'Sam').detail).toBe('Off: no role gives it');
	});

	test('an allow on a write says the read comes with it, not that the read was allowed', () => {
		const sam = editor({
			overrides: [{ permission: 'vehicle.expense.write', effect: 'allow' }],
			permissions: [
				{ permission: 'vehicle.expense.write', via: 'override', roleIds: [] },
				{ permission: 'vehicle.expense.read', via: 'override', roleIds: [] }
			]
		});

		expect(explain(sam, 'vehicle.expense.write', 'Sam').detail).toBe('Allowed just for Sam');
		expect(explain(sam, 'vehicle.expense.read', 'Sam').detail).toBe(
			'On: comes with "Add and edit expenses"'
		);
	});

	test('a role grant names the role from the person record', () => {
		const sam = editor({
			permissions: [{ permission: 'vehicle.expense.write', via: 'role', roleIds: ['r-editor'] }]
		});

		expect(explain(sam, 'vehicle.expense.write', 'Sam')).toEqual({
			on: true,
			detail: 'On from Editor'
		});
	});
});
