import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { LocationPrecision } from '#lib/types/index.ts';
import LocationChip from '../LocationChip.svelte';
import { DEMO_FIX, formatAccuracy, type LocationFix } from '../position.ts';

type Success = (position: { coords: { latitude: number; longitude: number; accuracy: number } }) => void;
type Failure = (error: { code: number; PERMISSION_DENIED: 1; TIMEOUT: 3 }) => void;

const getCurrentPosition = vi.fn<(ok: Success, fail: Failure, options: object) => void>();
const { places } = vi.hoisted(() => ({
	places: vi.fn<(point: { latE6: number; lngE6: number }) => Promise<unknown[]>>()
}));

vi.mock('#lib/services/location-api.ts', () => ({ locationApi: { places } }));

beforeEach(() => {
	getCurrentPosition.mockReset();
	places.mockReset();
	places.mockResolvedValue([]);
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
		label?: string | null;
		withPlaces?: boolean;
	} = {}
) {
	const onChange = vi.fn<(value: LocationFix | null) => void>();
	const onLabel = vi.fn<(label: string) => void>();
	render(LocationChip, {
		props: {
			id: 'test',
			value: props.value ?? null,
			precision: props.precision ?? 'exact',
			demo: props.demo ?? false,
			auto: props.auto,
			label: props.label ?? null,
			onChange,
			...(props.withPlaces && { onLabel })
		}
	});
	return { onChange, onLabel };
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

	test('suggests your own nearby places for the pinned point and picks one', async () => {
		places.mockResolvedValue([
			{ label: 'Corner Fuel', distanceM: 20, uses: 3 },
			{ label: 'Car Wash', distanceM: 90, uses: 1 }
		]);
		const point = { latE6: 45123456, lngE6: -100654321, accuracyM: 8 };
		const { onLabel } = mount({ value: point, label: 'corner fuel', withPlaces: true });
		const group = await screen.findByRole('group', { name: 'Your places nearby' });
		expect(places).toHaveBeenCalledWith(point);
		expect(group).toHaveTextContent('Corner Fuel 66 ft Car Wash 295 ft');
		expect(screen.getByRole('button', { name: /Corner Fuel/ })).toHaveAttribute('aria-pressed', 'true');
		expect(screen.getByText('corner fuel')).toBeInTheDocument();
		expect(screen.queryByTestId('test-provider-hint')).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: /Car Wash/ }));
		expect(onLabel).toHaveBeenCalledWith('Car Wash');
	});

	test('asks for nothing without a label handler, and keeps the hint when nothing is near', async () => {
		const point = { latE6: 1, lngE6: 2, accuracyM: null };
		mount({ value: point });
		expect(places).not.toHaveBeenCalled();
		cleanup();
		mount({ value: point, withPlaces: true });
		await waitFor(() => expect(places).toHaveBeenCalledOnce());
		expect(screen.getByTestId('test-provider-hint')).toBeInTheDocument();
	});
});
