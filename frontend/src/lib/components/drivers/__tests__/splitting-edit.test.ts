import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { Driver, SplitRules } from '#lib/types/index.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { appStore } from '#lib/stores/app.svelte.ts';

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
const ALEX = driver('a', 'Alex');
const SAM = driver('s', 'Sam');
const JO = driver('j', 'Jo');

const SAVED: SplitRules = { running: { kind: 'distance' }, ownership: { kind: 'payer' } };

async function mount(drivers: Driver[] = [ALEX, SAM], saved: SplitRules = SAVED) {
	rules.mockResolvedValue(saved);
	render(SplittingSection, { props: { vehicleId: 'car-1', drivers } });
	await screen.findByText('Running costs');
}

async function choose(group: 'running' | 'ownership', option: string) {
	const trigger = document.getElementById(`split-${group}`) as HTMLElement;
	await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
	await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
	const item = await screen.findByRole('option', { name: option });
	await fireEvent.pointerUp(item, { button: 0, pointerType: 'mouse' });
	await fireEvent.click(item);
}

const share = (name: string) =>
	screen.getByRole('spinbutton', { name: `${name}'s share, in percent` }) as HTMLInputElement;
const notices = (type: string) =>
	appStore.notifications.filter(n => n.type === type).map(n => n.message);

beforeEach(() => {
	appStore.reset();
	setRules.mockImplementation(async (_id, next) => next);
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe('choosing how a group is split', () => {
	test('picking a plain rule saves it for this car, keeps the other group, and confirms', async () => {
		await mount();

		await choose('running', 'Equally');

		await waitFor(() => expect(setRules).toHaveBeenCalledOnce());
		expect(setRules).toHaveBeenCalledWith('car-1', {
			running: { kind: 'equal' },
			ownership: { kind: 'payer' }
		});
		expect(rules).toHaveBeenCalledWith('car-1');
		await waitFor(() => expect(notices('success')).toEqual(['Splitting saved.']));
		expect(document.getElementById('split-running')).toHaveTextContent('Equally');
	});

	test('switching ownership costs back to "Not split" changes only the ownership rule', async () => {
		await mount([ALEX, SAM], {
			running: { kind: 'equal' },
			ownership: { kind: 'fixed', shares: { a: 70, s: 30 } }
		});

		await choose('ownership', 'Not split');

		await waitFor(() => expect(setRules).toHaveBeenCalledOnce());
		expect(setRules).toHaveBeenCalledWith('car-1', {
			running: { kind: 'equal' },
			ownership: { kind: 'payer' }
		});
		await waitFor(() => expect(screen.queryByText('Alex 70% · Sam 30%')).toBeNull());
	});

	test('a rejected save says why and the old rule stays shown', async () => {
		setRules.mockRejectedValue(new ApiError('Only the owner can change splitting', 403));
		await mount();

		await choose('running', 'Equally');

		await waitFor(() =>
			expect(notices('error')).toEqual([
				"Couldn't save the splitting. Only the owner can change splitting."
			])
		);
		expect(notices('success')).toEqual([]);
		expect(document.getElementById('split-running')).toHaveTextContent('By distance driven');
	});
});

describe('fixed percentages', () => {
	test('start from an even split, with the remainder on the first driver, and save nothing yet', async () => {
		await mount([ALEX, SAM, JO]);

		await choose('running', 'Fixed percentages');

		expect(share('Alex').value).toBe('34');
		expect(share('Sam').value).toBe('33');
		expect(share('Jo').value).toBe('33');
		expect(screen.getByText('Adds up to 100%')).toBeInTheDocument();
		expect(setRules).not.toHaveBeenCalled();
	});

	test('with six drivers each gets 16% and the first takes the 4% left over', async () => {
		const six = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => driver(id, `Driver ${id}`));
		await mount(six);

		await choose('running', 'Fixed percentages');

		expect(six.map(d => share(d.name).value)).toEqual(['20', '16', '16', '16', '16', '16']);
		expect(screen.getByText('Adds up to 100%')).toBeInTheDocument();
	});

	test('accepting the suggested split without typing saves the shares as numbers', async () => {
		await mount();
		await choose('running', 'Fixed percentages');

		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

		await waitFor(() => expect(setRules).toHaveBeenCalledOnce());
		expect(setRules).toHaveBeenCalledWith('car-1', {
			running: { kind: 'fixed', shares: { a: 50, s: 50 } },
			ownership: { kind: 'payer' }
		});
	});

	test('shares over 100 cannot be saved either', async () => {
		await mount();
		await choose('running', 'Fixed percentages');

		await fireEvent.input(share('Alex'), { target: { value: '70' } });
		await fireEvent.input(share('Sam'), { target: { value: '40' } });

		expect(screen.getByText('Adds up to 110%. It needs to be 100%.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
	});

	test('picking a plain rule while editing percentages closes the editor and saves that rule', async () => {
		await mount();
		await choose('running', 'Fixed percentages');
		expect(share('Alex')).toBeInTheDocument();

		await choose('running', 'Equally');

		await waitFor(() => expect(setRules).toHaveBeenCalledOnce());
		expect(setRules.mock.calls[0]?.[1].running).toEqual({ kind: 'equal' });
		expect(screen.queryByRole('spinbutton')).toBeNull();
	});

	test('shares that do not add up to 100 cannot be saved, and say what they add up to', async () => {
		await mount();
		await choose('running', 'Fixed percentages');

		await fireEvent.input(share('Alex'), { target: { value: '60' } });
		await fireEvent.input(share('Sam'), { target: { value: '30' } });

		expect(screen.getByText('Adds up to 90%. It needs to be 100%.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
	});

	test('saving sends the shares as numbers, leaves out a 0% driver, and shows what the server stored', async () => {
		setRules.mockImplementation(async (_id, next) => ({
			...next,
			ownership: { kind: 'fixed', shares: { a: 65, s: 35 } }
		}));
		await mount([ALEX, SAM, JO]);
		await choose('ownership', 'Fixed percentages');

		await fireEvent.input(share('Alex'), { target: { value: '60' } });
		await fireEvent.input(share('Sam'), { target: { value: '40' } });
		await fireEvent.input(share('Jo'), { target: { value: '0' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

		await waitFor(() => expect(setRules).toHaveBeenCalledOnce());
		expect(setRules).toHaveBeenCalledWith('car-1', {
			running: { kind: 'distance' },
			ownership: { kind: 'fixed', shares: { a: 60, s: 40 } }
		});
		expect(await screen.findByText('Alex 65% · Sam 35%')).toBeInTheDocument();
		expect(screen.queryByText('Alex 60% · Sam 40%')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
	});

	test('a failed save keeps the editor open with what was typed', async () => {
		setRules.mockRejectedValue(new ApiError('Server is busy', 503));
		await mount();
		await choose('running', 'Fixed percentages');
		await fireEvent.input(share('Alex'), { target: { value: '80' } });
		await fireEvent.input(share('Sam'), { target: { value: '20' } });

		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

		await waitFor(() => expect(notices('error')).toHaveLength(1));
		expect(share('Alex').value).toBe('80');
		expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
	});

	test('Cancel closes the editor without saving', async () => {
		await mount();
		await choose('running', 'Fixed percentages');

		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

		expect(screen.queryByRole('spinbutton')).toBeNull();
		expect(setRules).not.toHaveBeenCalled();
		expect(document.getElementById('split-running')).toHaveTextContent('By distance driven');
	});

	test('while a save is in flight the choices and Save are disabled', async () => {
		let finish: (value: SplitRules) => void = () => {};
		setRules.mockImplementation(
			() =>
				new Promise(resolve => {
					finish = resolve;
				})
		);
		await mount();
		await choose('running', 'Fixed percentages');
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

		expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
		expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
		expect(document.getElementById('split-ownership')).toBeDisabled();

		finish({ running: { kind: 'fixed', shares: { a: 50, s: 50 } }, ownership: { kind: 'payer' } });
		await waitFor(() => expect(document.getElementById('split-ownership')).toBeEnabled());
	});
});
