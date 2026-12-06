import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { LocationPrecision } from '#lib/types/index.ts';
import LocationChip from '../LocationChip.svelte';
import { DEMO_FIX, formatAccuracy, type LocationFix } from '../position.ts';

type Success = (position: { coords: { latitude: number; longitude: number; accuracy: number } }) => void;
type Failure = (error: { code: number; PERMISSION_DENIED: 1; TIMEOUT: 3 }) => void;

const getCurrentPosition = vi.fn<(ok: Success, fail: Failure, options: object) => void>();

beforeEach(() => {
	getCurrentPosition.mockReset();
	vi.stubGlobal('navigator', { ...navigator, geolocation: { getCurrentPosition } });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function mount(
	props: {
		value?: LocationFix | null;
		precision?: LocationPrecision;
		demo?: boolean;
		auto?: boolean;
	} = {}
) {
	const onChange = vi.fn<(value: LocationFix | null) => void>();
	render(LocationChip, {
		props: {
			id: 'test',
			value: props.value ?? null,
			precision: props.precision ?? 'exact',
			demo: props.demo ?? false,
			auto: props.auto,
			onChange
		}
	});
	return { onChange };
}

const succeed = (latitude: number, longitude: number, accuracy = 12) =>
	getCurrentPosition.mockImplementation(ok => ok({ coords: { latitude, longitude, accuracy } }));

describe('formatAccuracy', () => {
	test('follows the distance unit', () => {
		expect(formatAccuracy(8, 'miles')).toBe('±26 ft');
		expect(formatAccuracy(8, 'kilometers')).toBe('±8 m');
	});
});

describe('LocationChip', () => {
	test('reads nothing until tapped, then pins the point in microdegrees', async () => {
		succeed(51.5007292, -0.1246254);
		const { onChange } = mount();
		expect(getCurrentPosition).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
		await waitFor(() =>
			expect(onChange).toHaveBeenCalledWith({ latE6: 51500729, lngE6: -124625, accuracyM: 12 })
		);
		expect(getCurrentPosition).toHaveBeenCalledOnce();
	});

	test('rounds the point to the chosen precision before handing it back', async () => {
		succeed(51.5007292, -0.1246254);
		const { onChange } = mount({ precision: 'city' });
		await fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
		await waitFor(() =>
			expect(onChange).toHaveBeenCalledWith({ latE6: 51500000, lngE6: -100000, accuracyM: 12 })
		);
	});

	test('the demo uses the fixed made-up position and never asks the browser', async () => {
		const { onChange } = mount({ demo: true });
		await fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
		await waitFor(() => expect(onChange).toHaveBeenCalledWith(DEMO_FIX));
		expect(getCurrentPosition).not.toHaveBeenCalled();
	});

	test('auto-tag reads once on open when nothing is pinned yet', async () => {
		succeed(10, 20);
		const { onChange } = mount({ auto: true });
		await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
		cleanup();
		getCurrentPosition.mockClear();
		mount({ auto: true, value: { latE6: 1, lngE6: 2, accuracyM: null } });
		expect(getCurrentPosition).not.toHaveBeenCalled();
	});

	test('a blocked permission explains how to allow it', async () => {
		getCurrentPosition.mockImplementation((_ok, fail) =>
			fail({ code: 1, PERMISSION_DENIED: 1, TIMEOUT: 3 })
		);
		const { onChange } = mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'Location access is blocked for this site.'
		);
		expect(onChange).not.toHaveBeenCalled();
	});

	test('a pinned point shows its coordinates, accuracy, the place-finder hint and remove', async () => {
		const { onChange } = mount({ value: { latE6: 45123456, lngE6: -100654321, accuracyM: 8 } });
		expect(screen.getByText('Pinned location')).toBeInTheDocument();
		expect(screen.getByTestId('test-point')).toHaveTextContent('45.1235° N, 100.6543° W');
		expect(screen.getByText(/±26 ft/)).toBeInTheDocument();
		expect(screen.getByTestId('test-provider-hint')).toHaveTextContent(
			'Add a place finder in Settings › Providers for names'
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Remove location' }));
		expect(onChange).toHaveBeenCalledWith(null);
	});
});
