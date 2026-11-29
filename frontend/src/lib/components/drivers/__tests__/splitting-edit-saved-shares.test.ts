import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { Driver, SplitRules } from '#lib/types/index.ts';

const rules = vi.fn<(vehicleId: string) => Promise<SplitRules>>();
const setRules = vi.fn<(vehicleId: string, next: SplitRules) => Promise<SplitRules>>();

vi.mock('#lib/services/driver-api.ts', () => ({
	driverApi: {
		rules: (vehicleId: string) => rules(vehicleId),
		setRules: (vehicleId: string, next: SplitRules) => setRules(vehicleId, next)
	}
}));

const SplittingSection = (await import('../SplittingSection.svelte')).default;

const driver = (id: string, name: string): Driver =>
	({ id, guest: false, name, color: null, archived: false }) as Driver;
const DRIVERS = [driver('a', 'Alex'), driver('s', 'Sam')];

const SAVED: SplitRules = {
	running: { kind: 'distance' },
	ownership: { kind: 'fixed', shares: { a: 70, s: 30 } }
};

const share = (name: string) =>
	screen.getByRole('spinbutton', { name: `${name}'s share, in percent` }) as HTMLInputElement;
const editOwnership = () =>
	screen.getByRole('button', { name: 'Edit ownership costs percentages' });

beforeEach(async () => {
	rules.mockResolvedValue(SAVED);
	setRules.mockImplementation(async (_id, next) => next);
	render(SplittingSection, { props: { vehicleId: 'car-1', drivers: DRIVERS } });
	await screen.findByText('Alex 70% · Sam 30%');
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe('editing saved fixed percentages', () => {
	test('Edit opens the editor with the saved numbers, not an even split', async () => {
		await fireEvent.click(editOwnership());

		expect(share('Alex').value).toBe('70');
		expect(share('Sam').value).toBe('30');
		expect(screen.getByText('Adds up to 100%')).toBeInTheDocument();
		expect(setRules).not.toHaveBeenCalled();
	});

	test('changing them and saving replaces only those shares', async () => {
		await fireEvent.click(editOwnership());
		await fireEvent.input(share('Alex'), { target: { value: '60' } });
		await fireEvent.input(share('Sam'), { target: { value: '40' } });

		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

		await waitFor(() => expect(setRules).toHaveBeenCalledOnce());
		expect(setRules).toHaveBeenCalledWith('car-1', {
			running: { kind: 'distance' },
			ownership: { kind: 'fixed', shares: { a: 60, s: 40 } }
		});
		expect(await screen.findByText('Alex 60% · Sam 40%')).toBeInTheDocument();
	});

	test('Cancel keeps the saved percentages and shows Edit again', async () => {
		await fireEvent.click(editOwnership());
		await fireEvent.input(share('Alex'), { target: { value: '10' } });

		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

		expect(screen.getByText('Alex 70% · Sam 30%')).toBeInTheDocument();
		expect(editOwnership()).toBeInTheDocument();
		expect(setRules).not.toHaveBeenCalled();
	});

	test('Edit moves focus to the first share, and Cancel or Save brings it back to Edit', async () => {
		await fireEvent.click(editOwnership());
		await waitFor(() => expect(document.activeElement).toBe(share('Alex')));

		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(document.activeElement).toBe(editOwnership()));

		await fireEvent.click(editOwnership());
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(screen.queryByRole('spinbutton')).toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(editOwnership()));
	});

	test('a driver with no saved share starts blank, not at 0', async () => {
		cleanup();
		rules.mockResolvedValue({
			running: { kind: 'distance' },
			ownership: { kind: 'fixed', shares: { a: 100 } }
		});
		render(SplittingSection, { props: { vehicleId: 'car-1', drivers: DRIVERS } });
		await screen.findByText('Alex 100%');

		await fireEvent.click(editOwnership());

		expect(share('Alex').value).toBe('100');
		expect(share('Sam').value).toBe('');
	});

	test('Edit cannot be pressed while a save is in flight', async () => {
		setRules.mockImplementation(() => new Promise(() => {}));
		const trigger = document.getElementById('split-running') as HTMLElement;
		await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
		await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
		const equally = await screen.findByRole('option', { name: 'Equally' });
		await fireEvent.pointerUp(equally, { button: 0, pointerType: 'mouse' });
		await fireEvent.click(equally);

		await waitFor(() => expect(setRules).toHaveBeenCalledOnce());
		expect(editOwnership()).toBeDisabled();
	});

	test('a group without fixed percentages has no Edit button', () => {
		expect(screen.queryByRole('button', { name: 'Edit running costs percentages' })).toBeNull();
	});
});
