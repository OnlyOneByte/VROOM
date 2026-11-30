import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import ExpenseFormHeader from '../ExpenseFormHeader.svelte';

describe('the quick-add expense header', () => {
	it('centres the shared page header title row through its slot, not the DOM depth', () => {
		render(ExpenseFormHeader, { title: 'New expense', onBack: () => {}, quick: true });

		const wrapper = screen.getByTestId('quick-add-header');
		const row = screen
			.getByRole('heading', { level: 1, name: 'New expense' })
			.closest('[data-slot="page-header-title-row"]');
		expect(row, 'the page header still names its title row').not.toBeNull();
		expect(wrapper).toContainElement(row as HTMLElement);
		expect(wrapper).toHaveClass(
			'text-center',
			'[&_[data-slot=page-header-title-row]]:justify-items-center'
		);
	});
});
