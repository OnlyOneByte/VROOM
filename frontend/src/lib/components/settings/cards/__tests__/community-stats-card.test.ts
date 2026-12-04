import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { CommunityStatsUpdate } from '#lib/types/index.ts';
import CommunityStatsCard from '../CommunityStatsCard.svelte';

type Save = (updates: CommunityStatsUpdate) => Promise<void>;

function mount(
	props: { optIn?: boolean; region?: string | null; minGroup?: number; onSave?: Save } = {}
) {
	const onSave = vi.fn<Save>(props.onSave ?? (() => Promise.resolve()));
	const result = render(CommunityStatsCard, {
		props: {
			optIn: props.optIn ?? false,
			region: props.region ?? null,
			minGroup: props.minGroup,
			onSave
		}
	});
	return { ...result, onSave };
}

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

function trigger(id: string): HTMLElement {
	const el = document.getElementById(id);
	if (!el) throw new Error(`missing trigger ${id}`);
	return el;
}

async function pickOption(id: string, name: string) {
	await fireEvent.click(trigger(id));
	await settle();
	await fireEvent.pointerUp(screen.getByRole('option', { name }));
	await settle();
}

function toggle(): HTMLElement {
	return screen.getByRole('switch', { name: 'Include my vehicles in community stats' });
}

afterEach(() => {
	cleanup();
});

describe('CommunityStatsCard', () => {
	test("names the server's publication threshold when it is raised", () => {
		mount({ minGroup: 45 });
		expect(screen.getByText(/groups of about 45 or more people/)).toBeInTheDocument();
	});

	test('shows the consent copy, off by default and with no region', () => {
		mount();
		expect(
			screen.getByRole('heading', { level: 2, name: 'Community comparisons' })
		).toBeInTheDocument();
		expect(screen.getByText(/Share anonymous averages from your vehicles/)).toBeInTheDocument();
		expect(
			screen.getByText(
				'Only averages and rounded group sizes for groups of about 30 or more people are ever shown, both with random noise added — never your own numbers.'
			)
		).toBeInTheDocument();
		expect(
			screen.getByText('Never used: VIN, plate, nickname, notes, photos or locations.')
		).toBeInTheDocument();
		expect(
			screen.getByText(/the distance driven, worked out from your odometer readings/)
		).toBeInTheDocument();
		expect(
			screen.getByText(
				"Dates and odometer readings are used to work these out, for example the 12 months, how long you've had the vehicle, and the distance driven. They're never shown or stored in the stats."
			)
		).toBeInTheDocument();
		expect(
			screen.getByText("Off by default. Turning it on or off doesn't change your own data.")
		).not.toHaveClass('italic');
		const details = screen.getByText(/left out of the next daily refresh/).closest('details');
		expect(details).not.toBeNull();
		expect(
			details!.compareDocumentPosition(toggle()) & Node.DOCUMENT_POSITION_FOLLOWING,
			'the details come before the switch, so people can read them before opting in'
		).toBeTruthy();
		expect(toggle()).toHaveAttribute('aria-checked', 'false');
		expect(document.getElementById('community-region-country')).toBeNull();
		expect(document.getElementById('community-region-subdivision')).toBeNull();
	});

	test('turning it on saves the opt-in', async () => {
		const { onSave } = mount();
		await fireEvent.click(toggle());
		await settle();
		expect(onSave).toHaveBeenCalledWith({ communityStatsOptIn: true });
	});

	test('the region is offered once sharing is on', () => {
		mount({ optIn: true });
		expect(trigger('community-region-country')).toHaveTextContent('Not set');
	});

	test('turning it off saves straight away with no confirmation', async () => {
		const { onSave } = mount({ optIn: true });
		expect(toggle()).toHaveAttribute('aria-checked', 'true');
		await fireEvent.click(toggle());
		await settle();
		expect(onSave).toHaveBeenCalledWith({ communityStatsOptIn: false });
		expect(screen.queryByRole('alertdialog')).toBeNull();
	});

	test('the switch is disabled and shows progress while a save is in flight', async () => {
		let finish: () => void = () => {};
		mount({ onSave: () => new Promise<void>(resolve => (finish = resolve)) });
		await fireEvent.click(toggle());
		await settle();
		expect(toggle()).toHaveAttribute('aria-checked', 'true');
		expect(toggle()).toBeDisabled();
		expect(screen.getByTestId('community-saving')).toBeInTheDocument();
		finish();
		await settle();
		expect(screen.queryByTestId('community-saving')).toBeNull();
	});

	test('a region save shows progress beside the region and disables the pickers', async () => {
		let finish: () => void = () => {};
		mount({ optIn: true, onSave: () => new Promise<void>(resolve => (finish = resolve)) });
		await pickOption('community-region-country', 'Germany');
		expect(screen.getByTestId('community-region-saving')).toBeInTheDocument();
		expect(trigger('community-region-country')).toBeDisabled();
		expect(screen.queryByTestId('community-saving')).toBeNull();
		finish();
		await settle();
		expect(screen.queryByTestId('community-region-saving')).toBeNull();
	});

	test('the region label row reserves the spinner height so the pickers never shift', () => {
		mount({ optIn: true });
		expect(screen.getByTestId('community-region-label-row')).toHaveClass('min-h-4');
	});

	test('a long country name is truncated inside its trigger', () => {
		mount({ optIn: true, region: 'GS' });
		const label = trigger('community-region-country').querySelector('span.truncate');
		expect(label).toHaveTextContent('South Georgia & South Sandwich Islands');
	});

	test('a failed save puts the switch back to the saved value', async () => {
		mount({ onSave: () => Promise.reject(new Error('boom')) });
		await fireEvent.click(toggle());
		await settle();
		expect(toggle()).toHaveAttribute('aria-checked', 'false');
		expect(toggle()).not.toBeDisabled();
	});

	test('picking a country saves it as the region', async () => {
		const { onSave } = mount({ optIn: true });
		await pickOption('community-region-country', 'Germany');
		expect(onSave).toHaveBeenCalledWith({ communityRegion: 'DE' });
	});

	test('a country with states offers them, and picking one saves the subdivision', async () => {
		const { onSave } = mount({ optIn: true, region: 'US' });
		expect(trigger('community-region-country')).toHaveTextContent('United States');
		expect(trigger('community-region-subdivision')).toHaveTextContent('Not set');
		await pickOption('community-region-subdivision', 'California');
		expect(onSave).toHaveBeenCalledWith({ communityRegion: 'US-CA' });
	});

	test('a saved subdivision shows both its country and its name', () => {
		mount({ optIn: true, region: 'CA-ON' });
		expect(trigger('community-region-country')).toHaveTextContent('Canada');
		expect(trigger('community-region-subdivision')).toHaveTextContent('Ontario');
	});

	test('clearing the state keeps the country, and Not set clears the region', async () => {
		const { onSave } = mount({ optIn: true, region: 'US-CA' });
		await pickOption('community-region-subdivision', 'Not set');
		expect(onSave).toHaveBeenLastCalledWith({ communityRegion: 'US' });
		cleanup();
		const second = mount({ optIn: true, region: 'DE' });
		await pickOption('community-region-country', 'Not set');
		expect(second.onSave).toHaveBeenLastCalledWith({ communityRegion: null });
	});

	test('re-picking the saved region does not save again', async () => {
		const { onSave } = mount({ optIn: true, region: 'DE' });
		await pickOption('community-region-country', 'Germany');
		expect(onSave).not.toHaveBeenCalled();
	});
});
