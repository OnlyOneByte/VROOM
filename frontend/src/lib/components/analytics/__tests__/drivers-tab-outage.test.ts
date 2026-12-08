import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/svelte';
import { ApiError } from '#lib/utils/error-handling.ts';
import type { Vehicle } from '#lib/types/index.ts';

const api = vi.hoisted(() => ({ stats: vi.fn(), balances: vi.fn() }));

vi.mock('#lib/services/driver-api.ts', () => ({
	driverApi: { stats: () => api.stats(), balances: () => api.balances() }
}));

import Harness from './DriversScopeHarness.svelte';

const vehicles = [{ id: 'a', make: 'Honda', model: 'Civic', year: 2021 } as Vehicle];
const failed = () => Promise.reject(new ApiError('boom', 500));
const found = { timeout: 5000 };

afterEach(() => {
	cleanup();
	api.stats.mockReset();
	api.balances.mockReset();
});

describe('DriversTab inside a page error scope', () => {
	test('counts as one whole-tab failure when both of its cards fail', async () => {
		api.stats.mockImplementation(failed);
		api.balances.mockImplementation(failed);
		render(Harness, { props: { vehicles } });

		expect(await screen.findByText("Couldn't load the driver figures", {}, found)).toBeVisible();
		expect(await screen.findByText("Couldn't load the balances", {}, found)).toBeVisible();
		await waitFor(() => expect(screen.getByTestId('whole-tab-errors')).toHaveTextContent('1'));
	});

	test('does not count when only one of its cards fails', async () => {
		api.stats.mockImplementation(failed);
		api.balances.mockImplementation(() => new Promise(() => {}));
		render(Harness, { props: { vehicles } });

		expect(await screen.findByText("Couldn't load the driver figures", {}, found)).toBeVisible();
		expect(await screen.findByLabelText('Loading balances', {}, found)).toBeInTheDocument();
		expect(screen.getByTestId('whole-tab-errors')).toHaveTextContent('0');
	});

	test('stops counting once a retry brings one card back', async () => {
		api.stats.mockImplementation(failed);
		api.balances.mockImplementation(failed);
		render(Harness, { props: { vehicles } });
		await waitFor(
			() => expect(screen.getByTestId('whole-tab-errors')).toHaveTextContent('1'),
			found
		);

		api.balances.mockResolvedValue(null);
		screen.getAllByRole('button', { name: 'Retry' })[1]!.click();

		await waitFor(() => expect(screen.getByTestId('whole-tab-errors')).toHaveTextContent('0'));
		expect(screen.getByText("Couldn't load the driver figures")).toBeVisible();
	});
});
