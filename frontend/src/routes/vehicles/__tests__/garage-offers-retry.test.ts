import { expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const offersChunk = vi.hoisted(() => ({ fail: true }));
const getVehicles = vi.fn(() => Promise.resolve([]));
const listTransfers = vi.fn(() =>
	Promise.resolve({
		offers: [],
		photoCopies: [],
		rules: { photosNotCopied: 'keep', copiedOriginals: 'keep', pendingInvites: 'move' }
	})
);

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => getVehicles(), getVehicleStats: vi.fn() }
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpenseSummary: () => Promise.resolve({ totalAmount: 0, categoryBreakdown: [] })
	}
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { query: () => Promise.resolve({ series: [] }) }
}));
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: { listReceived: () => Promise.resolve([]), accept: vi.fn(), decline: vi.fn() }
}));
vi.mock('#lib/services/transfer-api.ts', () => ({
	transferApi: { list: () => listTransfers(), accept: vi.fn() }
}));
vi.mock('#lib/components/vehicles/TransferNotices.svelte', async importOriginal => {
	if (offersChunk.fail) {
		offersChunk.fail = false;
		throw new Error('Failed to fetch dynamically imported module');
	}
	return importOriginal();
});

import Page from '../+page.svelte';

test('when the ownership offers fail to load, Retry loads them again', async () => {
	render(Page);

	await screen.findByText("Couldn't load ownership offers");
	expect(listTransfers).not.toHaveBeenCalled();
	screen.getByRole('button', { name: /Retry/ }).click();

	await waitFor(() => expect(listTransfers).toHaveBeenCalled());
	await waitFor(() => expect(screen.queryByText("Couldn't load ownership offers")).toBeNull());
	expect(getVehicles).toHaveBeenCalledTimes(1);
});
