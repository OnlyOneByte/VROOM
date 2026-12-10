import { beforeAll, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import DatePicker from '../date-picker.svelte';
import DateRangePicker from '../date-range-picker.svelte';
import { warmCalendars } from '../../../../test-utils/date-picker';

beforeAll(warmCalendars);

async function openPicker(initial: string | undefined) {
	const state = { value: initial };
	render(DatePicker, {
		props: {
			id: 'when',
			get value() {
				return state.value;
			},
			set value(next: string | undefined) {
				state.value = next;
			}
		}
	});
	await fireEvent.click(document.getElementById('when') as Element);
	await screen.findByRole('grid', {}, { timeout: 5000 });
	return { state };
}

const monthSelect = () => screen.getAllByRole('combobox', { name: 'Select a month' })[0]!;
const yearSelect = () => screen.getAllByRole('combobox', { name: 'Select a year' })[0]!;

async function showsDay(iso: string) {
	await vi.waitFor(() =>
		expect(
			document.querySelector(`[data-bits-day][data-value="${iso}"]:not([data-outside-month])`)
		).not.toBeNull()
	);
}

function dayCell(iso: string) {
	return document.querySelector(`[data-bits-day][data-value="${iso}"]`) as Element;
}

function weekRows(grid: HTMLElement) {
	return within(grid).getAllByRole('row').length - 1;
}

describe('DatePicker month and year', () => {
	test('the header has named month and year selects bounded from 1980 to next year', async () => {
		await openPicker('2026-02-10');
		const year = yearSelect();
		expect(within(monthSelect()).getAllByRole('option')).toHaveLength(12);
		const years = within(year)
			.getAllByRole('option')
			.map(option => Number((option as HTMLOptionElement).value));
		expect(years[0]).toBe(1980);
		expect(years.at(-1)).toBe(new Date().getFullYear() + 1);
		expect((year as HTMLSelectElement).value).toBe('2026');
	});

	test('choosing a year and a month jumps the grid there', async () => {
		await openPicker('2026-02-10');
		await fireEvent.change(yearSelect(), { target: { value: '2019' } });
		await fireEvent.change(monthSelect(), { target: { value: '6' } });
		await showsDay('2019-06-15');
	});

	test('Previous and Next stop at the first and last years in the list', async () => {
		await openPicker('2026-02-10');
		const lastYear = String(new Date().getFullYear() + 1);
		await fireEvent.change(yearSelect(), { target: { value: '1980' } });
		await fireEvent.change(monthSelect(), { target: { value: '1' } });
		await showsDay('1980-01-15');
		expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
		await fireEvent.change(yearSelect(), { target: { value: lastYear } });
		await fireEvent.change(monthSelect(), { target: { value: '12' } });
		await showsDay(`${lastYear}-12-15`);
		expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
	});

	test('the grid shows six weeks in February and March alike', async () => {
		await openPicker('2026-02-10');
		expect(weekRows(screen.getByRole('grid'))).toBe(6);
		await fireEvent.change(monthSelect(), { target: { value: '3' } });
		await showsDay('2026-03-31');
		expect(weekRows(screen.getByRole('grid'))).toBe(6);
	});
});

describe('DatePicker typed entry', () => {
	test('a typed date is saved on Enter and closes the calendar', async () => {
		const model = await openPicker('2026-02-10');
		const field = screen.getByLabelText('Type a date');
		await fireEvent.input(field, { target: { value: '3/14/2015' } });
		await fireEvent.keyDown(field, { key: 'Enter' });
		expect(model.state.value).toBe('2015-03-14');
		await expect.poll(() => screen.queryByRole('grid')).toBeNull();
	});

	test('an invalid date shows an error tied to the field and saves nothing', async () => {
		const model = await openPicker('2026-02-10');
		const field = screen.getByLabelText('Type a date');
		await fireEvent.input(field, { target: { value: '13/45/2019' } });
		await fireEvent.keyDown(field, { key: 'Enter' });
		const error = await screen.findByRole('alert');
		expect(error).toHaveTextContent("That date doesn't exist.");
		expect(field).toHaveAttribute('aria-invalid', 'true');
		expect(field.getAttribute('aria-describedby')).toBe(error.id);
		expect(model.state.value).toBe('2026-02-10');
		expect(screen.getByRole('grid')).toBeInTheDocument();
		await fireEvent.input(field, { target: { value: '3/14/201' } });
		expect(screen.queryByRole('alert')).toBeNull();
		expect(field).not.toHaveAttribute('aria-invalid');
	});

	test('the field opens a phone keyboard with separators and a Done key', async () => {
		await openPicker(undefined);
		const field = screen.getByLabelText('Type a date');
		expect(field).not.toHaveAttribute('inputmode');
		expect(field).toHaveAttribute('enterkeyhint', 'done');
	});

	test('the Set button saves a typed date, for keyboards without Enter', async () => {
		const model = await openPicker('2026-02-10');
		const set = screen.getByRole('button', { name: 'Set' });
		expect(set).toBeDisabled();
		await fireEvent.input(screen.getByLabelText('Type a date'), {
			target: { value: '3/14/2015' }
		});
		expect(set).toBeEnabled();
		await fireEvent.click(set);
		expect(model.state.value).toBe('2015-03-14');
	});

	test('Escape cancels a typed date and saves nothing', async () => {
		const model = await openPicker('2026-02-10');
		const field = screen.getByLabelText('Type a date') as HTMLInputElement;
		await fireEvent.input(field, { target: { value: '3/14/2015' } });
		await fireEvent.keyDown(field, { key: 'Escape' });
		await fireEvent.blur(field);
		expect(model.state.value).toBe('2026-02-10');
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('leaving the field with a valid date saves nothing until Enter', async () => {
		const model = await openPicker('2026-02-10');
		const field = screen.getByLabelText('Type a date');
		await fireEvent.input(field, { target: { value: '3/14/2015' } });
		await fireEvent.blur(field);
		expect(model.state.value).toBe('2026-02-10');
		expect(screen.getByRole('grid')).toBeInTheDocument();
	});

	test('an invalid date left on blur shows the error and keeps the value', async () => {
		const model = await openPicker(undefined);
		const field = screen.getByLabelText('Type a date');
		await fireEvent.input(field, { target: { value: 'soon' } });
		await fireEvent.blur(field);
		expect(await screen.findByRole('alert')).toHaveTextContent(/Enter a date as/);
		expect(model.state.value).toBeUndefined();
	});
	test('clearing a date before 1980 keeps its year in the list', async () => {
		const { state } = await openPicker('1975-03-05');
		await fireEvent.click(dayCell('1975-03-05'));
		await vi.waitFor(() => expect(state.value).toBeUndefined());
		await showsDay('1975-03-05');
		expect((yearSelect() as HTMLSelectElement).value).toBe('1975');
	});
});

describe('DateRangePicker month and year', () => {
	test('restarting a range that began before 1980 keeps its year in the list', async () => {
		render(DateRangePicker, {
			props: { startValue: '1975-03-01', endValue: '1975-03-10', id: 'old' }
		});
		await fireEvent.click(document.getElementById('old') as Element);
		await screen.findAllByRole('grid', {}, { timeout: 5000 });
		await fireEvent.click(dayCell('1975-03-04'));
		await fireEvent.click(dayCell('1975-03-04'));
		await showsDay('1975-03-04');
		expect((yearSelect() as HTMLSelectElement).value).toBe('1975');
	});

	test('with two months shown, December of the last year shows November and December', async () => {
		render(DateRangePicker, { props: { id: 'late' } });
		await fireEvent.click(document.getElementById('late') as Element);
		const grids = await screen.findAllByRole('grid', {}, { timeout: 5000 });
		expect(grids).toHaveLength(2);
		const lastYear = new Date().getFullYear() + 1;
		await fireEvent.change(yearSelect(), { target: { value: String(lastYear) } });
		await fireEvent.change(monthSelect(), { target: { value: '12' } });
		await showsDay(`${lastYear}-11-15`);
		await showsDay(`${lastYear}-12-15`);
		expect(
			document.querySelector(`[data-bits-day][data-value="${lastYear + 1}-01-15"]`)
		).toBeNull();
	});

	test('has named, bounded selects and keeps six weeks across months', async () => {
		render(DateRangePicker, {
			props: { startValue: '2026-02-03', endValue: '2026-02-09', id: 'span' }
		});
		await fireEvent.click(document.getElementById('span') as Element);
		const grids = await screen.findAllByRole('grid', {}, { timeout: 5000 });
		for (const grid of grids) expect(weekRows(grid)).toBe(6);
		const years = within(yearSelect())
			.getAllByRole('option')
			.map(option => Number((option as HTMLOptionElement).value));
		expect(years[0]).toBe(1980);
		expect(years.at(-1)).toBe(new Date().getFullYear() + 1);
		await fireEvent.change(yearSelect(), { target: { value: '2012' } });
		await showsDay('2012-02-01');
		for (const grid of screen.getAllByRole('grid')) expect(weekRows(grid)).toBe(6);
	});

	test('Previous stops at January of the first year in the list', async () => {
		render(DateRangePicker, { props: { id: 'edge' } });
		await fireEvent.click(document.getElementById('edge') as Element);
		await screen.findAllByRole('grid', {}, { timeout: 5000 });
		await fireEvent.change(yearSelect(), { target: { value: '1980' } });
		await fireEvent.change(monthSelect(), { target: { value: '1' } });
		await showsDay('1980-01-15');
		expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
	});

	test('picking only a start day keeps the calendar and its year select working', async () => {
		render(DateRangePicker, { props: { id: 'fresh' } });
		await fireEvent.click(document.getElementById('fresh') as Element);
		await screen.findAllByRole('grid', {}, { timeout: 5000 });
		await fireEvent.change(monthSelect(), { target: { value: '2' } });
		await fireEvent.change(yearSelect(), { target: { value: '2014' } });
		await showsDay('2014-02-03');
		await fireEvent.click(
			document.querySelector('[data-bits-day][data-value="2014-02-03"]') as Element
		);
		await fireEvent.change(yearSelect(), { target: { value: '2013' } });
		await showsDay('2013-02-03');
		expect(within(yearSelect()).getAllByRole('option')[0]).toHaveValue('1980');
	});
});
