import { describe, expect, test } from 'vitest';
import { render } from '@testing-library/svelte';
import VehicleSelectField from '../VehicleSelectField.svelte';
import { makeVehicle } from './expense-form-fixtures';

describe('VehicleSelectField height', () => {
	test('the vehicle chip is 40px at every width, and a quiet value chip rather than a filled one', () => {
		const { container } = render(VehicleSelectField, {
			props: {
				vehicles: [makeVehicle('v1'), makeVehicle('v2')],
				value: 'v1',
				onSelect: () => {}
			}
		});
		const trigger = container.querySelector('#vehicle') as HTMLElement;
		expect(trigger.classList.contains('data-[size=default]:h-10')).toBe(true);
		expect([...trigger.classList].some(c => c.startsWith('sm:data-[size=default]:h-'))).toBe(false);
		expect(trigger.classList.contains('bg-primary')).toBe(false);
	});
});
