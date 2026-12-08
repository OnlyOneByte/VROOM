import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/svelte';
import { ApiError } from '#lib/utils/error-handling.ts';
import type { Vehicle } from '#lib/types/index.ts';

const api = vi.hoisted(() => ({ stats: vi.fn() }));

vi.mock('#lib/services/driver-api.ts', () => ({
	driverApi: { stats: () => api.stats() }
}));
vi.mock('#lib/components/drivers/BalancesCard.svelte', () => {
	throw new Error('chunk failed');
});

import Harness from './DriversScopeHarness.svelte';

const vehicles = [{ id: 'a', make: 'Honda', model: 'Civic', year: 2021 } as Vehicle];

afterEach(() => {
	cleanup();
	api.stats.mockReset();
});

describe('DriversTab when the balances card fails to load', () => {
	test('counts as one whole-tab failure when the driver figures fail too', async () => {
		api.stats.mockImplementation(() => Promise.reject(new ApiError('boom', 500)));
		render(Harness, { props: { vehicles } });

		expect(await screen.findByText("Couldn't load balances", {}, { timeout: 5000 })).toBeVisible();
		await waitFor(() => expect(screen.getByTestId('whole-tab-errors')).toHaveTextContent('1'));
	});
});
