import { beforeAll, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { CalendarDate } from '@internationalized/date';
import RangeCalendar from '../range-calendar.svelte';
import { warmCalendars } from '../../../../../test-utils/date-picker';

beforeAll(warmCalendars);

async function showsDay(iso: string) {
	await vi.waitFor(() =>
		expect(
			document.querySelector(`[data-bits-day][data-value="${iso}"]:not([data-outside-month])`)
		).not.toBeNull()
	);
}

describe('two-month range calendar captions', () => {
	test("the second month's month select keeps that month's year", async () => {
		render(RangeCalendar, {
			props: {
				numberOfMonths: 2,
				captionLayout: 'dropdown',
				placeholder: new CalendarDate(2026, 12, 1),
				years: [2025, 2026, 2027, 2028],
				minValue: new CalendarDate(2025, 1, 1),
				maxValue: new CalendarDate(2028, 12, 31)
			}
		});
		await showsDay('2027-01-15');
		const secondMonth = screen.getAllByRole('combobox', { name: 'Select a month' })[1]!;
		await fireEvent.change(secondMonth, { target: { value: '3' } });
		await showsDay('2027-02-15');
		await showsDay('2027-03-15');
	});
});
