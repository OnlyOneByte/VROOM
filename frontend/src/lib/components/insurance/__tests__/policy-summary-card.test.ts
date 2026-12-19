import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { InsurancePolicy } from '#lib/types/index.ts';
import { toDateInputValue } from '#lib/utils/formatters.ts';
import { makePolicy, makeTerm } from './insurance-fixtures.ts';

vi.mock('$app/paths', async () => ({
	resolve: (await import('./insurance-fixtures.ts')).resolveRoute
}));

const PolicySummaryCard = (await import('../PolicySummaryCard.svelte')).default;

function mount(policy: InsurancePolicy, vehicleNames: string[] = []) {
	return render(PolicySummaryCard, { props: { policy, vehicleNames } });
}

afterEach(() => {
	cleanup();
});

describe('PolicySummaryCard', () => {
	const current = makeTerm({ endDate: '2099-01-01', policyNumber: 'T-1', monthlyCost: 150 });

	test('links to the policy and lists its number, cars and monthly cost', () => {
		mount(makePolicy({ id: 'p-4', terms: [current] }), ['Daily', 'Weekend']);
		const link = screen.getByRole('link', { name: /Acme Mutual/ });
		expect(link).toHaveAttribute('href', '/insurance/p-4');
		expect(link).toHaveTextContent('Policy #T-1 · Daily, Weekend');
		expect(link).toHaveTextContent('$150.00/mo');
	});

	test('the policy number on the policy wins over the term', () => {
		mount(makePolicy({ policyNumber: 'P-7', terms: [current] }));
		expect(screen.getByText('Policy #P-7')).toBeInTheDocument();
	});

	test('an inactive policy shows the Inactive badge', () => {
		mount(makePolicy({ isActive: false, terms: [current] }));
		expect(screen.getByText('Inactive')).toBeInTheDocument();
	});

	test('an active policy ending soon shows the expiry badge', () => {
		const soon = new Date();
		soon.setDate(soon.getDate() + 10);
		const endDate = toDateInputValue(soon);
		mount(makePolicy({ terms: [makeTerm({ endDate, monthlyCost: 150 })] }));
		expect(screen.getByText('10 days left')).toBeInTheDocument();
		expect(screen.queryByText('Inactive')).toBeNull();
	});

	test('a policy with no terms shows no cost and no detail line text', () => {
		mount(makePolicy());
		const link = screen.getByRole('link', { name: /Acme Mutual/ });
		expect(link).not.toHaveTextContent('/mo');
		expect(link).not.toHaveTextContent('Policy #');
	});
});
