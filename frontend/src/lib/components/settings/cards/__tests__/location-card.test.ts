import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { LocationPrecision, LocationSettingsUpdate } from '#lib/types/index.ts';
import LocationCard from '../LocationCard.svelte';

type Save = (updates: LocationSettingsUpdate) => Promise<void>;
type DeleteAll = (options: { labels: boolean }) => Promise<void>;

function mount(
	props: {
		enabled?: boolean;
		precision?: LocationPrecision;
		autoTag?: boolean;
		readonly?: boolean;
		onSave?: Save;
	} = {}
) {
	const onSave = vi.fn<Save>(props.onSave ?? (() => Promise.resolve()));
	const onDeleteAll = vi.fn<DeleteAll>(() => Promise.resolve());
	render(LocationCard, {
		props: {
			enabled: props.enabled ?? false,
			precision: props.precision ?? 'exact',
			autoTag: props.autoTag ?? false,
			readonly: props.readonly,
			onSave,
			onDeleteAll
		}
	});
	return { onSave, onDeleteAll };
}

const master = () => screen.getByRole('switch', { name: 'Tag entries with a location' });

afterEach(() => {
	cleanup();
});

describe('LocationCard', () => {
	test('is off by default and explains what is stored before anything is read', () => {
		mount();
		expect(master()).toHaveAttribute('aria-checked', 'false');
		expect(screen.getByText(/Nothing is read until you tap “Add location”/)).toBeInTheDocument();
		expect(screen.getByText(/never used in community comparisons/)).toBeInTheDocument();
		expect(screen.queryByRole('radiogroup', { name: 'Precision' })).toBeNull();
		expect(screen.queryByRole('switch', { name: 'Tag new entries automatically' })).toBeNull();
	});

	test('turning it on saves and shows precision and auto-tag while it saves', async () => {
		const { onSave } = mount({ onSave: () => new Promise(() => undefined) });
		await fireEvent.click(master());
		expect(onSave).toHaveBeenCalledWith({ locationEnabled: true });
		await waitFor(() =>
			expect(screen.getByRole('radiogroup', { name: 'Precision' })).toBeInTheDocument()
		);
		expect(screen.getByRole('switch', { name: 'Tag new entries automatically' })).toBeDisabled();
		expect(screen.getByTestId('location-saving')).toBeInTheDocument();
	});

	test('precision and auto-tag save one field each', async () => {
		const { onSave } = mount({ enabled: true });
		await fireEvent.click(screen.getByRole('radio', { name: 'About 1 km' }));
		expect(onSave).toHaveBeenLastCalledWith({ locationPrecision: 'approx' });
		await waitFor(() =>
			expect(screen.getByRole('switch', { name: 'Tag new entries automatically' })).toBeEnabled()
		);
		await fireEvent.click(screen.getByRole('switch', { name: 'Tag new entries automatically' }));
		expect(onSave).toHaveBeenLastCalledWith({ locationAutoTag: true });
	});

	test('a failed save puts the switch back', async () => {
		mount({ onSave: () => Promise.reject(new Error('offline')) });
		await fireEvent.click(master());
		await waitFor(() => expect(master()).toHaveAttribute('aria-checked', 'false'));
		expect(master()).toBeEnabled();
	});

	test('delete all asks first and passes the place-name choice', async () => {
		const { onDeleteAll } = mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Delete all location data' }));
		const dialog = await screen.findByRole('alertdialog');
		expect(dialog).toHaveTextContent("This can't be undone.");
		expect(onDeleteAll).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('checkbox', { name: 'Also clear place names you typed' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Delete points' }));
		await waitFor(() => expect(onDeleteAll).toHaveBeenCalledWith({ labels: true }));
	});

	test('the demo shows a note, locked controls and no delete', () => {
		mount({ readonly: true });
		expect(screen.getByTestId('location-demo-note')).toHaveTextContent("Location tags can't be turned on in the demo.");
		expect(master()).toBeDisabled();
		expect(screen.queryByRole('button', { name: 'Delete all location data' })).toBeNull();
	});
});
