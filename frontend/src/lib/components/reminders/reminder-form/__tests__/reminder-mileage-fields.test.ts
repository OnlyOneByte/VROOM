import { afterEach, describe, expect, test } from 'vitest';
import { tick } from 'svelte';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import ReminderMileageFields from '../ReminderMileageFields.svelte';
import { ReminderFormState } from '../reminder-form-state.svelte';
import { makeVehicle } from './reminder-form-fixtures.ts';

afterEach(() => cleanup());

const miles = makeVehicle('v1', {
	unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
});
const km = makeVehicle('v2', {
	unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }
});

function setup(selected: string[]) {
	const form = new ReminderFormState();
	form.load(null, [miles, km]);
	form.values.selectedVehicleIds = selected;
	render(ReminderMileageFields, { props: { form, vehicles: [miles, km] } });
	return form;
}

function unitOf(input: HTMLElement): string | undefined {
	return input.parentElement?.querySelector('span')?.textContent?.trim();
}

describe('ReminderMileageFields', () => {
	test("both fields show the first selected vehicle's distance unit", async () => {
		const form = setup(['v2', 'v1']);

		expect(unitOf(screen.getByLabelText('Service interval *'))).toBe('km');
		expect(unitOf(screen.getByLabelText('Last serviced at'))).toBe('km');

		form.values.selectedVehicleIds = ['v1'];
		await tick();
		expect(unitOf(screen.getByLabelText('Service interval *'))).toBe('mi');
	});

	test('falls back to miles when no vehicle is selected', () => {
		setup([]);

		expect(unitOf(screen.getByLabelText('Service interval *'))).toBe('mi');
	});

	test('typed values reach the form', async () => {
		const form = setup(['v1']);

		await fireEvent.input(screen.getByLabelText('Service interval *'), {
			target: { value: '7500' }
		});
		await fireEvent.input(screen.getByLabelText('Last serviced at'), {
			target: { value: '41000' }
		});

		expect(Number(form.values.intervalMileage)).toBe(7500);
		expect(Number(form.values.lastServiceOdometer)).toBe(41000);
	});

	test('a typed or cleared last-service reading validates and saves', async () => {
		const form = setup(['v1']);
		form.values.name = 'Oil change';
		form.values.triggerMode = 'mileage';
		await fireEvent.input(screen.getByLabelText('Service interval *'), {
			target: { value: '5000' }
		});
		const last = screen.getByLabelText('Last serviced at');
		await fireEvent.input(last, { target: { value: '41000' } });

		expect(form.validate()).toBe(true);
		expect(form.toPayload()).toMatchObject({ intervalMileage: 5000, lastServiceOdometer: 41000 });

		await fireEvent.input(last, { target: { value: '' } });

		expect(form.validate()).toBe(true);
		expect(form.toPayload()).not.toHaveProperty('lastServiceOdometer');
	});

	test('each field is marked invalid and described by its own error', async () => {
		const form = setup(['v1']);
		const interval = screen.getByLabelText('Service interval *');
		const last = screen.getByLabelText('Last serviced at');
		expect(interval).toHaveAttribute('aria-invalid', 'false');
		expect(interval).not.toHaveAttribute('aria-describedby');

		form.errors = { ...form.errors, intervalMileage: 'Enter a service interval' };
		await tick();

		expect(interval).toHaveAttribute('aria-invalid', 'true');
		expect(interval).toHaveAccessibleDescription('Enter a service interval');
		expect(last).toHaveAttribute('aria-invalid', 'false');

		form.errors = { lastServiceOdometer: 'Must be 0 or more' };
		await tick();

		expect(interval).toHaveAttribute('aria-invalid', 'false');
		expect(last).toHaveAccessibleDescription('Must be 0 or more');
	});
});
