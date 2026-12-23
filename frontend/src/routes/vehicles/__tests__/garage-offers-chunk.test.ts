import { afterEach, describe, expect, test, vi } from 'vitest';
import { tick } from 'svelte';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { TransferOffer, TransferOverview, Vehicle } from '#lib/types/index.ts';
import { chunkLoadOrder } from '../../../test-utils/chunk-load-order.ts';

const mocks = vi.hoisted(() => ({
	chunkRequested: vi.fn(),
	failures: { left: 0 },
	held: { next: null as Promise<void> | null },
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
	const held = mocks.held.next;
	mocks.held.next = null;
	if (held) await held;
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

const OVERVIEW: TransferOverview = {
	offers: [OFFER],
	photoCopies: [],
	rules: { photosNotCopied: 'keep', copiedOriginals: 'keep', pendingInvites: 'move' }
};

async function offersErrorCard() {
	const title = await screen.findByText("Couldn't load ownership offers", {}, { timeout: 5000 });
	return title.closest<HTMLElement>('[data-slot="load-error-card"]')!;
}

afterEach(() => {
	mocks.failures.left = 0;
	mocks.held.next = null;
	cleanup();
	vi.clearAllMocks();
});

describe('the Garage offers panel when its code fails to load', chunkLoadOrder, () => {
	test('a Retry that fails again keeps the same card and focus, then suggests a reload', async () => {
		mocks.failures.left = 3;
		mocks.getVehicles.mockResolvedValue([CAMRY]);
		mocks.listTransfers.mockResolvedValue(OVERVIEW);
		render(Page);

		const errorCard = await offersErrorCard();
		const retry = within(errorCard).getByRole('button', { name: /Retry/ });
		retry.focus();

		await fireEvent.click(retry);
		await waitFor(() => expect(mocks.chunkRequested).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(retry).toHaveAttribute('aria-disabled', 'false'));
		expect(errorCard).toBeInTheDocument();
		expect(retry).toHaveFocus();
		expect(errorCard).toHaveTextContent('Check your connection and try again.');

		await fireEvent.click(retry);
		await waitFor(() =>
			expect(errorCard).toHaveTextContent(
				'Still not loading. Reload the page to get the latest version.'
			)
		);
		expect(errorCard).toBeInTheDocument();
		expect(retry).toHaveFocus();
		expect(mocks.chunkRequested).toHaveBeenCalledTimes(3);
		expect(mocks.getVehicles).toHaveBeenCalledTimes(1);
	}, 20_000);

	test('Retry keeps the focused card busy, then loads just the panel without reloading the garage', async () => {
		mocks.failures.left = 1;
		let release = () => {};
		mocks.held.next = new Promise<void>(resolve => (release = resolve));
		mocks.getVehicles.mockResolvedValue([CAMRY]);
		mocks.listTransfers.mockResolvedValue(OVERVIEW);
		render(Page);

		const errorCard = await offersErrorCard();
		expect(errorCard).toHaveTextContent('Check your connection and try again.');
		expect(screen.getByRole('list', { name: 'Your vehicles' })).toBeInTheDocument();
		expect(mocks.chunkRequested).toHaveBeenCalledTimes(1);

		const retry = within(errorCard).getByRole('button', { name: /Retry/ });
		retry.focus();
		await fireEvent.click(retry);
		await waitFor(() => expect(mocks.chunkRequested).toHaveBeenCalledTimes(2));
		await tick();

		expect(retry).toBeInTheDocument();
		expect(retry).toHaveFocus();
		expect(retry).toHaveAttribute('aria-disabled', 'true');
		expect(screen.queryByTestId('transfer-incoming')).toBeNull();

		release();
		const offer = await screen.findByTestId('transfer-incoming', {}, { timeout: 5000 });
		expect(offer).toHaveTextContent('Sam wants to make you the owner of “2019 Honda Civic”');
		await waitFor(() => expect(screen.queryByText("Couldn't load ownership offers")).toBeNull());
		expect(mocks.chunkRequested).toHaveBeenCalledTimes(2);
		expect(mocks.getVehicles).toHaveBeenCalledTimes(1);
	}, 20_000);
});
