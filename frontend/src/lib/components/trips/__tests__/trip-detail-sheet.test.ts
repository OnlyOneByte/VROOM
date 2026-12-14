import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { Expense, PaginatedResponse, Trip, TripRoute } from '#lib/types/index.ts';
import { dateOnlyToISO, formatDate, toDateInputValue } from '#lib/utils/formatters.ts';

const route = vi.fn<(id: string, vehicleId: string) => Promise<TripRoute>>();
const expenses =
	vi.fn<(vehicleId: string, params?: object) => Promise<PaginatedResponse<Expense>>>();

vi.mock('#lib/services/trip-api.ts', () => ({
	tripApi: { route: (id: string, vehicleId: string) => route(id, vehicleId) }
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpensesByVehicle: (vehicleId: string, params?: object) => expenses(vehicleId, params)
	}
}));

import TripDetailSheet from '../TripDetailSheet.svelte';

const TRIP: Trip = {
	id: 't1',
	vehicleId: 'v1',
	startOdometer: 1000,
	endOdometer: 1042,
	purpose: 'business',
	tripDate: '2026-11-10T10:30:00.000Z',
	startLocation: 'Home',
	endLocation: 'Office',
	startLatE6: 47_600_000,
	startLngE6: -122_330_000,
	endLatE6: 47_620_000,
	endLngE6: -122_350_000,
	gpsDistanceM: 64_374,
	startedAt: new Date(2026, 10, 10, 9).toISOString(),
	endedAt: new Date(2026, 10, 10, 10, 30).toISOString(),
	createdAt: '2026-11-10T10:30:00.000Z',
	updatedAt: '2026-11-10T10:30:00.000Z'
};

const checkin = (id: string, minute: number, extra: object = {}) => ({
	id,
	recordedAt: `2026-11-10T09:${String(minute).padStart(2, '0')}:00.000Z`,
	latE6: 47_610_000 + minute * 100,
	lngE6: -122_340_000,
	accuracyM: 8,
	kind: 'auto' as const,
	label: null,
	note: null,
	...extra
});

const FUEL = {
	id: 'e1',
	vehicleId: 'v1',
	userId: 'u1',
	tags: [],
	category: 'fuel',
	amount: 42.5,
	currency: 'USD',
	date: dateOnlyToISO('2026-11-10'),
	description: 'Shell on 5th',
	createdAt: '2026-11-10T12:00:00.000Z',
	updatedAt: '2026-11-10T12:00:00.000Z'
} as Expense;

const page = (data: Expense[], totalCount = data.length): PaginatedResponse<Expense> => ({
	data,
	pagination: { totalCount, limit: 50, offset: 0, hasMore: data.length < totalCount }
});

function show(
	props: Partial<{
		trip: Trip;
		seesExpenses: boolean;
		onEdit: () => void;
		onDelete: () => void;
	}> = {}
) {
	return render(TripDetailSheet, {
		open: true,
		trip: TRIP,
		vehicleName: 'Daily',
		distanceUnit: 'miles',
		seesExpenses: true,
		side: 'bottom',
		...props
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	route.mockResolvedValue({
		points: [checkin('c1', 10), checkin('c2', 20, { kind: 'manual', label: 'Toll', note: 'paid' })],
		hidden: false
	});
	expenses.mockResolvedValue(page([FUEL]));
});

afterEach(() => cleanup());

describe('trip detail', () => {
	test('shows both distances, the route sketch and each check-in', async () => {
		show();
		const detail = await screen.findByTestId('trip-detail');
		expect(within(detail).getByText('Home → Office')).toBeInTheDocument();
		expect(detail.textContent?.replace(/\s+/g, ' ')).toContain('42 mi');
		expect(detail.textContent?.replace(/\s+/g, ' ')).toContain('40 mi');
		const sketch = await screen.findByTestId('trip-route-sketch');
		expect(sketch.getAttribute('role')).toBe('img');
		expect(within(sketch).getByText(/2 check-ins, listed below/)).toBeInTheDocument();
		const items = within(screen.getByTestId('trip-checkins')).getAllByRole('listitem');
		expect(items.map(i => i.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
			expect.stringContaining('Automatic'),
			expect.stringMatching(/Toll paid$/)
		]);
		expect(route).toHaveBeenCalledWith('t1', 'v1');
	});

	test('lists the car’s expenses on the days the trip ran, by date', async () => {
		show();
		const list = await screen.findByTestId('trip-expenses');
		expect(within(list).getByText('Shell on 5th')).toBeInTheDocument();
		expect(list.textContent).toContain(formatDate(FUEL.date));
		expect(expenses).toHaveBeenCalledWith('v1', {
			startDate: toDateInputValue(TRIP.startedAt as string),
			endDate: toDateInputValue(TRIP.endedAt as string),
			limit: 50,
			sortBy: 'date',
			sortDir: 'asc'
		});
	});

	test('an overnight trip covers both days', async () => {
		show({ trip: { ...TRIP, endedAt: '2026-11-12T10:30:00.000Z' } });
		await screen.findByTestId('trip-expenses');
		const params = expenses.mock.calls[0]?.[1] as { startDate: string; endDate: string };
		expect(params.endDate > params.startDate).toBe(true);
		expect(screen.getByText('Expenses on the days of this trip')).toBeInTheDocument();
		expect(screen.queryByText('Expenses on the day of this trip')).toBeNull();
	});

	test('an overnight trip with no expenses says so for those days', async () => {
		expenses.mockResolvedValue(page([]));
		show({ trip: { ...TRIP, endedAt: '2026-11-12T10:30:00.000Z' } });
		expect(await screen.findByText('No expenses on this car on those days.')).toBeInTheDocument();
	});

	test('a one-day trip with no expenses says that day', async () => {
		expenses.mockResolvedValue(page([]));
		show();
		expect(await screen.findByText('No expenses on this car that day.')).toBeInTheDocument();
		expect(screen.getByText('Expenses on the day of this trip')).toBeInTheDocument();
	});

	test('a trip logged by hand looks up expenses on its day', async () => {
		show({ trip: { ...TRIP, startedAt: null, endedAt: null, gpsDistanceM: null } });
		await screen.findByText('Expenses on the day of this trip');
		const params = expenses.mock.calls[0]?.[1] as { startDate: string; endDate: string };
		expect(params.startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(params.endDate).toBe(params.startDate);
		expect(screen.queryByText('GPS')).toBeNull();
	});

	test('says when more expenses fall in the window than are shown', async () => {
		expenses.mockResolvedValue(page([FUEL], 51));
		show();
		expect(await screen.findByText('Showing the first 50.')).toBeInTheDocument();
	});

	test('without Show locations, says the route is hidden and draws nothing', async () => {
		route.mockResolvedValue({ points: [], hidden: true });
		show({ trip: { ...TRIP, startLatE6: null, startLngE6: null, endLatE6: null, endLngE6: null } });
		expect(await screen.findByTestId('trip-route-hidden')).toBeInTheDocument();
		expect(screen.queryByTestId('trip-route-sketch')).toBeNull();
		expect(screen.queryByTestId('trip-checkins')).toBeNull();
	});

	test('skips expenses for someone who cannot read them', async () => {
		show({ seesExpenses: false });
		await screen.findByTestId('trip-checkins');
		expect(expenses).not.toHaveBeenCalled();
		expect(screen.queryByText('Expenses on the day of this trip')).toBeNull();
	});

	test('a failed load offers Retry', async () => {
		route.mockRejectedValueOnce(new Error('offline'));
		show();
		await fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
		await waitFor(() => expect(screen.getByTestId('trip-checkins')).toBeInTheDocument());
		expect(route).toHaveBeenCalledTimes(2);
	});
});

describe('trip detail actions', () => {
	test('with no actions passed the sheet shows no Edit or Delete', async () => {
		show();
		await screen.findByTestId('trip-checkins');
		expect(screen.queryByRole('button', { name: 'Edit trip' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Delete trip' })).toBeNull();
	});

	test('Edit closes the sheet and hands off to the page', async () => {
		const onEdit = vi.fn();
		show({ onEdit });
		await fireEvent.click(await screen.findByRole('button', { name: 'Edit trip' }));
		expect(onEdit).toHaveBeenCalledOnce();
		expect(screen.queryByRole('button', { name: 'Delete trip' })).toBeNull();
		await waitFor(() => expect(screen.queryByTestId('trip-detail')).toBeNull());
	});

	test('Delete closes the sheet and hands off to the page', async () => {
		const onDelete = vi.fn();
		show({ onEdit: vi.fn(), onDelete });
		await fireEvent.click(await screen.findByRole('button', { name: 'Delete trip' }));
		expect(onDelete).toHaveBeenCalledOnce();
		await waitFor(() => expect(screen.queryByTestId('trip-detail')).toBeNull());
	});
});
