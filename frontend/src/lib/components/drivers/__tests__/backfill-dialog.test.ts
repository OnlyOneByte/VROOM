import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { BackfillSummary } from '#lib/types/index.ts';

const previewBackfill = vi.fn<() => Promise<BackfillSummary>>();
const backfill = vi.fn<() => Promise<BackfillSummary & { batchId: string }>>();
const backfills = vi.fn<() => Promise<unknown[]>>();
const undoBackfill = vi.fn<() => Promise<{ reverted: number }>>();

vi.mock('#lib/services/driver-api.ts', () => ({
	driverApi: {
		previewBackfill: () => previewBackfill(),
		backfill: () => backfill(),
		backfills: () => backfills(),
		undoBackfill: () => undoBackfill()
	}
}));

import { appStore } from '#lib/stores/app.svelte.ts';
import BackfillDialog, { rangeBounds } from '../BackfillDialog.svelte';

const settle = async () => {
	for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
};

const summary = (total: number): BackfillSummary => ({
	total,
	trips: total,
	readings: 0,
	expenses: 0,
	byDriver: total ? [{ driverId: 'd1', name: 'Sam', count: total }] : []
});

const mount = () =>
	render(BackfillDialog, {
		props: {
			open: true,
			vehicleId: 'car',
			drivers: [{ id: 'd1', guest: false, name: 'Sam', color: null, archived: false }]
		}
	});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

describe('BackfillDialog', () => {
	test('shows what will change before saving anything, then saves on request', async () => {
		previewBackfill.mockResolvedValue(summary(3));
		backfills.mockResolvedValue([]);
		backfill.mockResolvedValue({ ...summary(3), batchId: 'b1' });
		mount();
		await settle();
		expect(screen.getByRole('status').textContent).toContain('3 trips');
		expect(backfill).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('button', { name: 'Fill in 3' }));
		await settle();
		expect(backfill).toHaveBeenCalledTimes(1);
	});

	test('nothing to fill in leaves the button off', async () => {
		previewBackfill.mockResolvedValue(summary(0));
		backfills.mockResolvedValue([]);
		mount();
		await settle();
		expect(screen.getByRole('status').textContent).toContain('Nothing to fill in');
		expect((screen.getByRole('button', { name: 'Fill in' }) as HTMLButtonElement).disabled).toBe(
			true
		);
	});

	test('says so when the preview fails, and keeps the button off', async () => {
		previewBackfill.mockRejectedValue(new Error('offline'));
		backfills.mockResolvedValue([]);
		mount();
		await settle();
		expect(screen.getByRole('alert').textContent).toContain("Couldn't work out what would change");
		expect(screen.getByRole('alert').textContent).toContain('Offline.');
		expect((screen.getByRole('button', { name: 'Fill in' }) as HTMLButtonElement).disabled).toBe(
			true
		);
		previewBackfill.mockResolvedValue(summary(2));
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(screen.getByRole('status').textContent).toContain('2 trips');
	});

	test('after Retry, focus moves to the new Retry or to the next step, not back to the top', async () => {
		previewBackfill.mockRejectedValue(new Error('offline'));
		backfills.mockResolvedValue([]);
		mount();
		await settle();
		screen.getByRole('button', { name: 'Retry' }).focus();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Retry' }));
		previewBackfill.mockResolvedValue(summary(2));
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fill in 2' }));
	});

	test('a retry clicked without focusing the button, as Safari does, still moves on to Fill in', async () => {
		previewBackfill.mockRejectedValue(new Error('offline'));
		backfills.mockResolvedValue([]);
		mount();
		await settle();
		previewBackfill.mockResolvedValue(summary(2));
		(document.activeElement as HTMLElement | null)?.blur();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fill in 2' }));
	});

	test('a retry that works leaves focus alone when the user moved on while it ran', async () => {
		previewBackfill.mockRejectedValue(new Error('offline'));
		backfills.mockResolvedValue([]);
		mount();
		await settle();
		let answer: (value: BackfillSummary) => void = () => {};
		previewBackfill.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		screen.getByRole('button', { name: 'Retry' }).focus();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		const close = document.getElementById('backfill-close') as HTMLButtonElement;
		close.focus();
		answer(summary(2));
		await settle();
		expect(screen.getByRole('button', { name: 'Fill in 2' })).toBeTruthy();
		expect(document.activeElement).toBe(close);
	});

	test('undoing a fill-in after the preview failed clears the error once the new preview loads', async () => {
		previewBackfill.mockRejectedValueOnce(new Error('offline'));
		backfills.mockResolvedValue([
			{ id: 'b1', mode: 'logged', createdAt: '2026-11-20T10:00:00.000Z', total: 4 }
		]);
		undoBackfill.mockResolvedValue({ reverted: 4 });
		mount();
		await settle();
		expect(screen.getByRole('alert').textContent).toContain("Couldn't work out what would change");
		previewBackfill.mockResolvedValue(summary(4));
		await fireEvent.click(screen.getByRole('button', { name: /^Undo Who logged it · 4 entries/ }));
		await settle();
		expect(screen.queryByText("Couldn't work out what would change")).toBeNull();
		expect(screen.getByRole('status').textContent).toContain('4 trips');
	});

	test('when the preview fails after a fill-in, the fill-in is not reported as failed', async () => {
		previewBackfill.mockResolvedValueOnce(summary(3));
		backfills.mockResolvedValue([]);
		backfill.mockResolvedValue({ ...summary(3), batchId: 'b1' });
		const showError = vi.spyOn(appStore, 'showError');
		mount();
		await settle();
		previewBackfill.mockRejectedValue(new Error('offline'));
		await fireEvent.click(screen.getByRole('button', { name: 'Fill in 3' }));
		await settle();
		expect(showError).not.toHaveBeenCalled();
		expect(screen.getByRole('alert').textContent).toContain("Couldn't work out what would change");
	});

	test('a date range covers whole local days, from midnight to the end of the last day', () => {
		const { from, to } = rangeBounds('2024-03-01', '2024-03-31');
		expect(new Date(from)).toEqual(new Date(2024, 2, 1, 0, 0, 0, 0));
		expect(new Date(to)).toEqual(new Date(2024, 2, 31, 23, 59, 59, 999));
	});

	test('a recent fill-in can be undone', async () => {
		previewBackfill.mockResolvedValue(summary(0));
		backfills.mockResolvedValue([
			{ id: 'b1', mode: 'logged', createdAt: '2026-11-20T10:00:00.000Z', total: 4 }
		]);
		undoBackfill.mockResolvedValue({ reverted: 4 });
		mount();
		await settle();
		await fireEvent.click(screen.getByRole('button', { name: /^Undo Who logged it · 4 entries/ }));
		await settle();
		expect(undoBackfill).toHaveBeenCalledTimes(1);
	});
});
