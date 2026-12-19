import { expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';

const { previewChunk } = vi.hoisted(() => {
	let release: () => void = () => {};
	const gate = new Promise<void>(resolve => (release = resolve));
	return { previewChunk: { fails: true, loads: 0, gate, release: () => release() } };
});

vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	refreshAll: vi.fn()
}));

const CAMRY: Vehicle = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
};

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: vi.fn(() => Promise.resolve([CAMRY])),
		getVehicle: vi.fn(() => Promise.resolve(CAMRY))
	}
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpensesByVehicle: vi.fn(() => Promise.resolve({ data: [] })) }
}));

const PARKED: OfflineExpense = {
	id: 'offline_1',
	clientId: 'client-1',
	vehicleId: 'v1',
	tags: [],
	category: 'maintenance',
	amount: 12,
	date: '2026-06-10T12:00:00.000Z',
	timestamp: 1,
	synced: false
};

const loadPendingPhotos = vi.fn<(clientId: string) => Promise<File[]>>();
vi.mock('#lib/utils/sync/expense-outbox.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/utils/sync/expense-outbox.ts')>()),
	findParkedExpense: vi.fn(() => PARKED)
}));
vi.mock('#lib/utils/sync/outbox-photos.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/utils/sync/outbox-photos.ts')>()),
	loadPendingPhotos
}));

vi.mock('#lib/components/expenses/form/PendingPhotoPreview.svelte', async importOriginal => {
	previewChunk.loads += 1;
	if (previewChunk.fails) throw new TypeError('Failed to fetch dynamically imported module');
	await previewChunk.gate;
	return importOriginal();
});

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;

test('a working photos Retry focuses the photo picker while its preview is still loading', async () => {
	loadPendingPhotos.mockRejectedValueOnce(new Error('photo store unavailable'));
	render(ExpenseForm, { props: { queuedExpenseId: 'offline_1' } });
	const retry = await vi.waitFor(() =>
		screen.getByRole('button', { name: 'Retry', description: /Couldn't load this entry's photos/ })
	);
	await vi.waitFor(() => expect(previewChunk.loads).toBe(1));
	previewChunk.fails = false;
	loadPendingPhotos.mockResolvedValueOnce([]);

	retry.focus();
	await fireEvent.click(retry);

	const picker = await screen.findByRole('group', { name: 'Photos & receipts' });
	await vi.waitFor(() => expect(document.activeElement).toBe(picker));
	expect(picker).toHaveClass('focus-visible:ring-[3px]');
	expect(previewChunk.loads).toBe(2);

	previewChunk.release();
	expect(await screen.findByRole('button', { name: 'Add' })).toBeTruthy();
	expect(document.activeElement).toBe(picker);
});
