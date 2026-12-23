import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { chunkLoadOrder } from '../../../../test-utils/chunk-load-order.ts';

const { calendarRequested, showError } = vi.hoisted(() => ({
	calendarRequested: vi.fn(),
	showError: vi.fn()
}));

vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { showError } }));

vi.mock('../date-range-calendar.svelte', async importOriginal => {
	calendarRequested();
	if (calendarRequested.mock.calls.length <= 2) throw new Error('chunk failed to load');
	return importOriginal();
});

const DateRangePicker = (await import('../date-range-picker.svelte')).default;

describe('DateRangePicker calendar loading', chunkLoadOrder, () => {
	test('shows the range without the calendar code, loads it on hover, and retries after a failed open', async () => {
		render(DateRangePicker, {
			props: { startValue: '2026-05-10', endValue: '2026-06-02', id: 'range' }
		});
		const trigger = document.getElementById('range') as Element;
		await Promise.resolve();
		expect(trigger).toHaveTextContent(/May.*10.*2026.*–.*Jun.*2.*2026/);
		expect(calendarRequested).not.toHaveBeenCalled();

		await fireEvent.pointerEnter(trigger);
		await vi.waitFor(() => expect(calendarRequested).toHaveBeenCalledTimes(1));
		expect(showError).not.toHaveBeenCalled();

		await fireEvent.click(trigger);
		await vi.waitFor(() => expect(showError).toHaveBeenCalledOnce());
		expect(showError.mock.calls[0]?.[0]).toMatch(/^Couldn't open the calendar\./);
		await vi.waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
		expect(screen.queryAllByRole('grid')).toHaveLength(0);

		await fireEvent.click(trigger);
		expect(await screen.findAllByRole('grid', {}, { timeout: 5000 })).toHaveLength(2);
		expect(calendarRequested).toHaveBeenCalledTimes(3);
	});

	test('inside a sheet it shows one month, so the calendar fits the sheet', async () => {
		const sheet = document.body.appendChild(document.createElement('div'));
		sheet.setAttribute('role', 'dialog');
		render(DateRangePicker, { target: sheet, props: { id: 'in-sheet' } });
		await fireEvent.click(document.getElementById('in-sheet') as Element);
		expect(await screen.findAllByRole('grid', {}, { timeout: 5000 })).toHaveLength(1);
		sheet.remove();
	});

	test('an invalid date shows the placeholder', async () => {
		render(DateRangePicker, {
			props: { startValue: '2026-02-30', endValue: '2026-03-02', id: 'bad' }
		});
		expect(document.getElementById('bad')).toHaveTextContent('Pick a date range');
	});
});
