import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type {
	CheckinSettings,
	DistanceUnit,
	LocationPrecision,
	LocationSettingsUpdate
} from '#lib/types/index.ts';
import { DEFAULT_CHECKIN_SETTINGS } from '#lib/active-trip/auto-checkin.ts';
import LocationCard from '../LocationCard.svelte';

type Save = (updates: LocationSettingsUpdate) => Promise<void>;
type DeleteAll = (options: { labels: boolean }) => Promise<void>;

function mount(
	props: {
		enabled?: boolean;
		precision?: LocationPrecision;
		autoTag?: boolean;
		distanceUnit?: DistanceUnit;
		cadence?: CheckinSettings;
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
			cadence: props.cadence ?? DEFAULT_CHECKIN_SETTINGS,
			distanceUnit: props.distanceUnit ?? 'kilometers',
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

	test('auto check-in settings save the whole cadence, in the user’s distance unit', async () => {
		const { onSave } = mount({ enabled: true, distanceUnit: 'miles' });
		const every = screen.getByRole('radiogroup', { name: 'Check in every' });
		expect(within(every).getByRole('radio', { name: '5 min' })).toHaveAttribute(
			'aria-checked',
			'true'
		);
		await fireEvent.click(within(every).getByRole('radio', { name: '10 min' }));
		expect(onSave).toHaveBeenLastCalledWith({
			checkinSettings: { intervalMin: 10, distanceM: 1000, wakeLock: false }
		});
		const after = screen.getByRole('radiogroup', { name: 'Or check in after' });
		await waitFor(() =>
			expect(within(after).getByRole('radio', { name: '3.1 mi' })).not.toHaveAttribute(
				'data-disabled'
			)
		);
		await fireEvent.click(within(after).getByRole('radio', { name: '3.1 mi' }));
		expect(onSave).toHaveBeenLastCalledWith({
			checkinSettings: { intervalMin: 5, distanceM: 5000, wakeLock: false }
		});
		await waitFor(() =>
			expect(screen.getByRole('switch', { name: 'Keep the screen on during trips' })).toBeEnabled()
		);
		await fireEvent.click(screen.getByRole('switch', { name: 'Keep the screen on during trips' }));
		expect(onSave).toHaveBeenLastCalledWith({
			checkinSettings: { intervalMin: 5, distanceM: 1000, wakeLock: true }
		});
	});

	test('a cadence saved outside the presets still shows as chosen', () => {
		mount({ enabled: true, cadence: { intervalMin: 7, distanceM: 1500, wakeLock: false } });
		const every = screen.getByRole('radiogroup', { name: 'Check in every' });
		expect(within(every).getByRole('radio', { name: '7 min' })).toHaveAttribute(
			'aria-checked',
			'true'
		);
		const after = screen.getByRole('radiogroup', { name: 'Or check in after' });
		expect(within(after).getByRole('radio', { name: '1.5 km' })).toHaveAttribute(
			'aria-checked',
			'true'
		);
	});

	test.each([
		{ distanceM: 1003, distanceUnit: 'kilometers' as const, label: '1 km (1003 m)' },
		{ distanceM: 965, distanceUnit: 'miles' as const, label: '0.6 mi (965 m)' }
	])(
		'a saved $distanceM m close to a preset gets its own label',
		({ distanceM, distanceUnit, label }) => {
			mount({
				enabled: true,
				distanceUnit,
				cadence: { intervalMin: 5, distanceM, wakeLock: false }
			});
			const after = screen.getByRole('radiogroup', { name: 'Or check in after' });
			const labels = within(after)
				.getAllByRole('radio')
				.map(radio => radio.textContent?.trim());
			expect(new Set(labels).size).toBe(labels.length);
			expect(within(after).getByRole('radio', { name: label })).toHaveAttribute(
				'aria-checked',
				'true'
			);
		}
	);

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
		await fireEvent.click(
			screen.getByRole('checkbox', { name: 'Also clear place names you typed' })
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Delete points' }));
		await waitFor(() => expect(onDeleteAll).toHaveBeenCalledWith({ labels: true }));
	});

	test('the demo shows a note, locked controls and no delete', () => {
		mount({ readonly: true });
		expect(screen.getByTestId('location-demo-note')).toHaveTextContent(
			"Location tags can't be turned on in the demo."
		);
		expect(master()).toBeDisabled();
		expect(screen.queryByRole('button', { name: 'Delete all location data' })).toBeNull();
	});
});
