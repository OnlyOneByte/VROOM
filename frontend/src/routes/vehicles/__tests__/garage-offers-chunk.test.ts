import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { TransferOffer, TransferOverview, Vehicle } from '#lib/types/index.ts';

const mocks = vi.hoisted(() => ({
	chunkRequested: vi.fn(),
	failures: { left: 0 },
	getVehicles: vi.fn<() => Promise<Vehicle[]>>(),
	listTransfers: vi.fn<() => Promise<TransferOverview>>()
}));

vi.mock('$app/paths', () => ({
	resolve: (path: string, params?: { id: string }) => path.replace('[id]', params?.id ?? '')
}));
vi.mock('#lib/components/vehicles/TransferNotices.svelte', async importOriginal => {
	mocks.chunkRequested();
	if (mocks.failures.left > 0) {
		mocks.failures.left--;
		throw new Error('chunk failed to load');
	}
	return importOriginal();
});
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: () => mocks.getVehicles(),
		getVehicleStats: () => Promise.resolve({ currentOdometer: null })
	}
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpenseSummary: () =>
			Promise.resolve({ totalAmount: 0, categoryBreakdown: [], costBuckets: { byVehicle: [] } })
	}
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { query: () => Promise.resolve({ series: [] }) }
}));
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: { listReceived: () => Promise.resolve([]), accept: vi.fn(), decline: vi.fn() }
}));
vi.mock('#lib/services/transfer-api.ts', () => ({
	transferApi: { list: () => mocks.listTransfers() }
}));
vi.mock('svelte-sonner', () => ({ toast: { success: vi.fn() } }));

const Page = (await import('../+page.svelte')).default;

const CAMRY = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z'
} as Vehicle;
const OFFER: TransferOffer = {
	id: 't1',
	vehicleId: 'v3',
	vehicleName: '2019 Honda Civic',
	direction: 'incoming',
	personName: 'Sam',
	expiresAt: '2026-01-08T12:00:00.000Z',
	createdAt: '2026-01-01T12:00:00.000Z',
	oldOwnerStays: true,
	copyRoles: true,
	reminders: 'copy',
	copyInsuranceCosts: false,
	copyPhotos: false
};

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe('the Garage offers panel when its code fails to load', () => {
	test('Retry loads just the panel again, without reloading the garage', async () => {
		mocks.failures.left = 1;
		mocks.getVehicles.mockResolvedValue([CAMRY]);
		mocks.listTransfers.mockResolvedValue({
			offers: [OFFER],
			photoCopies: [],
			rules: { photosNotCopied: 'keep', copiedOriginals: 'keep', pendingInvites: 'move' }
		});
		render(Page);

		const card = await screen.findByText("Couldn't load ownership offers", {}, { timeout: 5000 });
		const errorCard = card.closest<HTMLElement>('[data-slot="load-error-card"]')!;
		expect(errorCard).toHaveTextContent('Check your connection and try again.');
		expect(screen.getByRole('list', { name: 'Your vehicles' })).toBeInTheDocument();
		expect(mocks.chunkRequested).toHaveBeenCalledTimes(1);

		await fireEvent.click(within(errorCard).getByRole('button', { name: /Retry/ }));

		const offer = await screen.findByTestId('transfer-incoming', {}, { timeout: 5000 });
		expect(offer).toHaveTextContent('Sam wants to make you the owner of “2019 Honda Civic”');
		await waitFor(() => expect(screen.queryByText("Couldn't load ownership offers")).toBeNull());
		expect(mocks.chunkRequested).toHaveBeenCalledTimes(2);
		expect(mocks.getVehicles).toHaveBeenCalledTimes(1);
	}, 20_000);
});
