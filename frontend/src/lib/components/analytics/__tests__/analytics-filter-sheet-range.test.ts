import { beforeAll, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import AnalyticsFilterSheet from '../AnalyticsFilterSheet.svelte';
import type { AnalyticsFilters } from '../analytics-filters';
import { warmCalendars } from '../../../../test-utils/date-picker';

beforeAll(warmCalendars);

const FEBRUARY: AnalyticsFilters = {
	range: 'custom',
	from: '2026-02-01',
	to: '2026-02-10',
	cars: []
};

async function openCustomRange(filters = FEBRUARY) {
	render(AnalyticsFilterSheet, {
		props: {
			menu: 'range',
			side: 'bottom',
			filters,
			vehicles: [],
			onChange: vi.fn()
		}
	});
	if (filters.range !== 'custom') {
		await fireEvent.click(screen.getByRole('button', { name: 'Pick custom dates' }));
	}
	await screen.findByRole('grid', {}, { timeout: 5000 });
	return { year: screen.getByRole('combobox', { name: 'Select a year' }) };
}

async function pick(year: string, month: string) {
	await fireEvent.change(screen.getByRole('combobox', { name: 'Select a year' }), {
		target: { value: year }
	});
	await fireEvent.change(screen.getByRole('combobox', { name: 'Select a month' }), {
		target: { value: month }
	});
}

async function showsDay(iso: string) {
	await vi.waitFor(() =>
		expect(
			document.querySelector(`[data-bits-day][data-value="${iso}"]:not([data-outside-month])`)
		).not.toBeNull()
	);
}

describe('the custom date range', () => {
	test('uses the same year list as the other date pickers', async () => {
		const { year } = await openCustomRange();
		const years = within(year)
			.getAllByRole('option')
			.map(option => Number((option as HTMLOptionElement).value));
		expect(years[0]).toBe(1980);
		expect(years.at(-1)).toBe(new Date().getFullYear() + 1);
	});

	test('Previous and Next stop at the ends of the year list', async () => {
		await openCustomRange();
		const lastYear = String(new Date().getFullYear() + 1);
		await pick('1980', '1');
		await showsDay('1980-01-15');
		expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
		await pick(lastYear, '12');
		await showsDay(`${lastYear}-12-15`);
		expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
	});

	test('clearing a day picked before 1980 keeps that year in the list', async () => {
		const { year } = await openCustomRange({ range: 'all', cars: [] });
		await showsDay('1970-01-15');
		const day = () => document.querySelector('[data-bits-day][data-value="1970-01-15"]')!;
		await fireEvent.click(day());
		await fireEvent.click(day());
		await showsDay('1970-01-15');
		expect((year as HTMLSelectElement).value).toBe('1970');
	});
});
