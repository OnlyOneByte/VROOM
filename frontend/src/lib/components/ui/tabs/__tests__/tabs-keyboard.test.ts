import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import TabsFixture from './TabsFixture.svelte';

const tab = (name: string) => screen.getByRole('tab', { name });

describe('Tabs', () => {
	test('wires each tab to its panel and shows only the selected panel', () => {
		render(TabsFixture);

		const one = tab('One');
		const panel = screen.getByRole('tabpanel');
		expect(screen.getByRole('tablist')).toHaveAttribute('aria-orientation', 'horizontal');
		expect(one).toHaveAttribute('aria-selected', 'true');
		expect(one).toHaveAttribute('aria-controls', panel.id);
		expect(panel).toHaveAttribute('aria-labelledby', one.id);
		expect(panel).toHaveTextContent('First panel');
		expect(tab('Three')).toHaveAttribute('aria-selected', 'false');
		expect(tab('Three')).toHaveAttribute('tabindex', '-1');
		expect(one).toHaveAttribute('tabindex', '0');
		expect(tab('Two')).toBeDisabled();
		const third = screen.getAllByRole('tabpanel', { hidden: true })[2];
		expect(third).not.toBeVisible();
		expect(third).toHaveAttribute('aria-labelledby', 'custom-three');
		expect(tab('Three')).toHaveAttribute('aria-controls', third?.id);
	});

	test('arrow keys move focus past disabled tabs, wrap around and select the focused tab', async () => {
		const onValueChange = vi.fn();
		render(TabsFixture, { onValueChange });

		tab('One').focus();
		await fireEvent.keyDown(tab('One'), { key: 'ArrowRight' });
		expect(tab('Three')).toHaveFocus();
		expect(tab('Three')).toHaveAttribute('aria-selected', 'true');
		expect(screen.getByTestId('current')).toHaveTextContent('three');
		expect(onValueChange).toHaveBeenLastCalledWith('three');

		await fireEvent.keyDown(tab('Three'), { key: 'ArrowRight' });
		expect(tab('One')).toHaveFocus();

		await fireEvent.keyDown(tab('One'), { key: 'ArrowLeft' });
		expect(tab('Three')).toHaveFocus();

		await fireEvent.keyDown(tab('Three'), { key: 'Home' });
		expect(tab('One')).toHaveFocus();

		await fireEvent.keyDown(tab('One'), { key: 'End' });
		expect(tab('Three')).toHaveFocus();
		expect(screen.getByRole('tabpanel')).toHaveTextContent('Third panel');
	});

	test('a click selects a tab and a disabled tab ignores it', async () => {
		render(TabsFixture);

		await fireEvent.click(tab('Two'));
		expect(screen.getByTestId('current')).toHaveTextContent('one');

		await fireEvent.click(tab('Three'));
		expect(screen.getByTestId('current')).toHaveTextContent('three');
		expect(tab('One')).toHaveAttribute('tabindex', '-1');
	});
});
