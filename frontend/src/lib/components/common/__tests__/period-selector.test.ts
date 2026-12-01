import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import PeriodSelector from '../period-selector.svelte';
import type { TimePeriod } from '#lib/constants/time-periods.ts';

afterEach(() => cleanup());

function setup(selectedPeriod: TimePeriod, isLoading = false) {
	const onPeriodChange = vi.fn();
	render(PeriodSelector, { props: { selectedPeriod, isLoading, onPeriodChange } });
	return { onPeriodChange, trigger: screen.getByRole('combobox', { name: 'Select time period' }) };
}

async function pickOption(trigger: HTMLElement, name: string): Promise<void> {
	await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
	await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
	const option = await screen.findByRole('option', { name });
	await fireEvent.pointerUp(option, { button: 0, pointerType: 'mouse' });
	await fireEvent.click(option);
}

describe('PeriodSelector', () => {
	test('names the selected period on the trigger', () => {
		const { trigger } = setup('90d');

		expect(trigger).toHaveTextContent('Last 90 days');
		expect(trigger).toBeEnabled();
	});

	test('asks for a period when the selected one is not a known option', () => {
		const { trigger } = setup('2y' as TimePeriod);

		expect(trigger).toHaveTextContent('Select period');
	});

	test('reports the picked period', async () => {
		const { trigger, onPeriodChange } = setup('30d');

		await pickOption(trigger, 'Last year');

		expect(onPeriodChange).toHaveBeenCalledExactlyOnceWith('1y');
	});

	test('cannot be changed while the data for a period is loading', () => {
		const { trigger } = setup('30d', true);

		expect(trigger).toBeDisabled();
		expect(trigger).toHaveTextContent('Last 30 days');
	});
});
