import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { ArchiveVehicleRequest, Vehicle } from '#lib/types/index.ts';
import { ApiError } from '#lib/utils/error-handling.ts';

const archiveVehicle = vi.fn<(id: string, data: ArchiveVehicleRequest) => Promise<Vehicle>>();
const addNotification = vi.fn<(n: { type: string; message: string }) => void>();

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		archiveVehicle: (id: string, data: ArchiveVehicleRequest) => archiveVehicle(id, data)
	}
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { addNotification: (n: { type: string; message: string }) => addNotification(n) }
}));

import ArchiveVehicleDialog from '../ArchiveVehicleDialog.svelte';

const archived = { id: 'v1', archivedAt: '2026-09-02T12:00:00.000Z' } as Vehicle;

function open(onArchived = vi.fn()) {
	render(ArchiveVehicleDialog, {
		open: true,
		vehicleId: 'v1',
		vehicleName: 'Old Civic',
		currency: 'USD',
		onArchived
	});
	return onArchived;
}

beforeEach(() => {
	vi.clearAllMocks();
	archiveVehicle.mockResolvedValue(archived);
});
afterEach(cleanup);

describe('the archive dialog', () => {
	test('a sale sends the date, the price and the note, then reports the archived car', async () => {
		const onArchived = open();
		expect(screen.getByRole('heading', { name: 'Archive Old Civic?' })).toBeInTheDocument();
		await fireEvent.input(screen.getByLabelText(/Sale price/), { target: { value: '4500.50' } });
		await fireEvent.input(screen.getByLabelText(/Note/), {
			target: { value: '  To a neighbour ' }
		});
		const form = screen.getByRole('button', { name: 'Archive vehicle' }).closest('form');
		await fireEvent.submit(form!);

		await waitFor(() => expect(onArchived).toHaveBeenCalledWith(archived));
		const [id, body] = archiveVehicle.mock.calls[0]!;
		expect(id).toBe('v1');
		expect(body.salePrice).toBe(4500.5);
		expect(body.note).toBe('To a neighbour');
		expect(typeof body.soldAt).toBe('string');
		expect(addNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
	});

	test('scrapping a car sends no sale and hides the sale fields', async () => {
		open();
		await fireEvent.click(screen.getByRole('radio', { name: 'Scrapped or gave it away' }));
		expect(screen.queryByLabelText(/Sale price/)).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Archive vehicle' }));

		await waitFor(() =>
			expect(archiveVehicle).toHaveBeenCalledWith('v1', {
				soldAt: null,
				salePrice: null,
				note: null
			})
		);
	});

	test('reopening the dialog starts from a clean form', async () => {
		const view = render(ArchiveVehicleDialog, {
			open: true,
			vehicleId: 'v1',
			vehicleName: 'Old Civic',
			currency: 'USD',
			onArchived: vi.fn()
		});
		await fireEvent.input(screen.getByLabelText(/Note/), { target: { value: 'Draft' } });
		await view.rerender({ open: false });
		await view.rerender({ open: true });
		expect(await screen.findByLabelText(/Note/)).toHaveValue('');
	});

	test('a failed save keeps the dialog open and says what went wrong', async () => {
		archiveVehicle.mockRejectedValueOnce(new ApiError('Network down', 500));
		const onArchived = open();
		await fireEvent.click(screen.getByRole('button', { name: 'Archive vehicle' }));

		await waitFor(() =>
			expect(addNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
		);
		expect(onArchived).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Archive vehicle' })).toBeEnabled();
	});
});
