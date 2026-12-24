import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { InsuranceTerm } from '#lib/types/index.ts';
import { chooseTermAction, makeTerm as term, settle } from './insurance-fixtures.ts';

const PolicyTermCard = (await import('../PolicyTermCard.svelte')).default;

beforeEach(() => {
	vi.clearAllMocks();
});

afterEach(() => {
	cleanup();
});

describe('PolicyTermCard content', () => {
	test('a current term shows only its expiry date', () => {
		render(PolicyTermCard, { props: { term: term({ endDate: '2099-06-01' }), isCurrent: true } });
		expect(screen.getByText('Current term')).toBeInTheDocument();
		expect(screen.getByText('Expires')).toBeInTheDocument();
		expect(screen.getByText('Jun 1, 2099')).toBeInTheDocument();
		expect(screen.queryByText('Start')).toBeNull();
	});

	test('a past term shows both start and end dates', () => {
		render(PolicyTermCard, { props: { term: term() } });
		expect(screen.getByText('Past term')).toBeInTheDocument();
		expect(screen.getByText('Start')).toBeInTheDocument();
		expect(screen.getByText('Jun 1, 2025')).toBeInTheDocument();
		expect(screen.getByText('End')).toBeInTheDocument();
		expect(screen.getByText('Jun 1, 2026')).toBeInTheDocument();
		expect(screen.queryByText('Expires')).toBeNull();
	});

	test('formats total and monthly costs as currency and lists vehicles', () => {
		render(PolicyTermCard, {
			props: {
				term: term({ totalCost: 1234.5, monthlyCost: 102.88, coverageDescription: 'Full cover' }),
				vehicleNames: ['Daily', '2019 Honda Civic']
			}
		});
		expect(screen.getByText('$1,234.50')).toBeInTheDocument();
		expect(screen.getByText('$102.88')).toBeInTheDocument();
		expect(screen.queryByText(/\/mo/)).toBeNull();
		expect(screen.getByText('Daily, 2019 Honda Civic')).toBeInTheDocument();
		expect(screen.getByText('Full cover')).toBeInTheDocument();
	});

	test('a zero total cost is still shown', () => {
		render(PolicyTermCard, { props: { term: term({ totalCost: 0 }) } });
		expect(screen.getByText('Total cost')).toBeInTheDocument();
		expect(screen.getByText('$0.00')).toBeInTheDocument();
	});

	test('blank costs show nothing rather than $0.00', () => {
		render(PolicyTermCard, {
			props: { term: term({ totalCost: null, monthlyCost: null }), isCurrent: true }
		});
		expect(screen.queryByText('Total cost')).toBeNull();
		expect(screen.queryByText('Monthly')).toBeNull();
		expect(screen.queryByText(/\$0\.00/)).toBeNull();
	});

	test('a monthly-only term shows the total its premium expense books', () => {
		render(PolicyTermCard, {
			props: { term: term({ totalCost: null, monthlyCost: 100 }), isCurrent: true }
		});
		expect(screen.getByText('$1,200.00')).toBeInTheDocument();
		expect(screen.getByText('$100.00')).toBeInTheDocument();
	});

	test('with both costs, the monthly figure follows the total, as analytics does', () => {
		render(PolicyTermCard, {
			props: { term: term({ totalCost: 1200, monthlyCost: 150 }), isCurrent: true }
		});
		expect(screen.getByText('$1,200.00')).toBeInTheDocument();
		expect(screen.getByText('$100.00')).toBeInTheDocument();
	});

	test('omits cost, vehicle and coverage rows when the data is absent', () => {
		render(PolicyTermCard, { props: { term: term() } });
		expect(screen.queryByText('Total cost')).toBeNull();
		expect(screen.queryByText('Monthly')).toBeNull();
		expect(screen.queryByText('Vehicles')).toBeNull();
	});
});

describe('PolicyTermCard actions', () => {
	test('renders no action buttons when no handlers are given', () => {
		render(PolicyTermCard, { props: { term: term(), isCurrent: true } });
		expect(screen.queryAllByRole('button')).toHaveLength(0);
	});

	test('edit passes the term to the handler', async () => {
		const onEdit = vi.fn<(t: InsuranceTerm) => void>();
		const t = term();
		render(PolicyTermCard, { props: { term: t, onEdit } });
		await chooseTermAction('Edit term');
		expect(onEdit).toHaveBeenCalledWith(t);
	});

	test('delete asks for confirmation before calling the handler', async () => {
		const onDelete = vi.fn<(t: InsuranceTerm) => void>();
		const t = term();
		render(PolicyTermCard, { props: { term: t, onDelete } });
		await chooseTermAction('Delete term');
		await settle();
		expect(onDelete).not.toHaveBeenCalled();
		const dialog = screen.getByRole('alertdialog');
		expect(within(dialog).getByText('Delete term?')).toBeInTheDocument();
		expect(within(dialog).getByText(/premium expense/)).toBeInTheDocument();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
		await settle();
		expect(onDelete).toHaveBeenCalledWith(t);
		await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
	});

	test('a current term lists each vehicle premium and Change split opens the term', async () => {
		const onEdit = vi.fn<(t: InsuranceTerm) => void>();
		const t = term({ totalCost: 1000 });
		render(PolicyTermCard, {
			props: {
				term: t,
				isCurrent: true,
				onEdit,
				premiumShares: {
					custom: true,
					rows: [
						{ name: 'Daily', amount: 640 },
						{ name: '2019 Honda Civic', amount: 360 }
					]
				}
			}
		});
		expect(screen.getByText('Premium per vehicle · custom split')).toBeInTheDocument();
		expect(screen.getByText('$640.00')).toBeInTheDocument();
		expect(screen.getByText('$360.00')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Change split' }));
		expect(onEdit).toHaveBeenCalledWith(t);
	});

	test('cancelling the confirmation leaves the term untouched', async () => {
		const onDelete = vi.fn<(t: InsuranceTerm) => void>();
		render(PolicyTermCard, { props: { term: term(), onDelete } });
		await chooseTermAction('Delete term');
		await settle();
		await fireEvent.click(
			within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' })
		);
		await settle();
		expect(onDelete).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
	});
});

const RECALCULATION = {
	storedPremium: 700,
	recalculatedPremium: 600,
	shares: [
		{ name: 'Daily', storedPremium: 350, recalculatedPremium: 300 },
		{ name: '2019 Honda Civic', storedPremium: 350, recalculatedPremium: 300 }
	]
};

describe('PolicyTermCard premium recalculation', () => {
	test('a term without a recalculation offers no Recalculate premium action', () => {
		const onRecalculate = vi.fn<() => Promise<void>>(() => Promise.resolve());
		render(PolicyTermCard, {
			props: { term: term({ monthlyCost: 100 }), isCurrent: true, onRecalculate }
		});
		expect(screen.queryByRole('button', { name: 'Recalculate premium' })).toBeNull();
		expect(screen.queryByTestId('premium-recalculation')).toBeNull();
	});

	test('shows the stored next to the recalculated premium and saves only after confirming', async () => {
		const onRecalculate = vi.fn<() => Promise<void>>(() => Promise.resolve());
		render(PolicyTermCard, {
			props: {
				term: term({ monthlyCost: 100 }),
				isCurrent: true,
				recalculation: RECALCULATION,
				onRecalculate
			}
		});
		const notice = screen.getByTestId('premium-recalculation');
		expect(within(notice).getByText(/\$700\.00/)).toBeInTheDocument();
		expect(within(notice).getByText(/\$600\.00/)).toBeInTheDocument();
		await fireEvent.click(within(notice).getByRole('button', { name: 'Recalculate premium' }));
		await settle();
		expect(onRecalculate).not.toHaveBeenCalled();
		const dialog = screen.getByRole('alertdialog');
		expect(within(dialog).getByText('Recalculate premium?')).toBeInTheDocument();
		const premium = within(dialog).getByRole('row', { name: /^Premium/ });
		expect(within(premium).getByText('$700.00')).toBeInTheDocument();
		expect(within(premium).getByText('$600.00')).toBeInTheDocument();
		const civic = within(dialog).getByRole('row', { name: /2019 Honda Civic/ });
		expect(within(civic).getByText('$350.00')).toBeInTheDocument();
		expect(within(civic).getByText('$300.00')).toBeInTheDocument();
		await fireEvent.click(
			within(dialog).getByRole('button', { name: 'Save recalculated premium' })
		);
		await settle();
		expect(onRecalculate).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
	});

	test('cancelling the recalculation saves nothing', async () => {
		const onRecalculate = vi.fn<() => Promise<void>>(() => Promise.resolve());
		render(PolicyTermCard, {
			props: { term: term(), recalculation: RECALCULATION, onRecalculate }
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Recalculate premium' }));
		await settle();
		await fireEvent.click(
			within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' })
		);
		await settle();
		expect(onRecalculate).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
	});

	test('a failed save keeps the dialog open to retry', async () => {
		const onRecalculate = vi.fn<() => Promise<void>>(() => Promise.reject(new Error('409')));
		render(PolicyTermCard, {
			props: { term: term(), recalculation: RECALCULATION, onRecalculate }
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Recalculate premium' }));
		await settle();
		await fireEvent.click(
			within(screen.getByRole('alertdialog')).getByRole('button', {
				name: 'Save recalculated premium'
			})
		);
		await settle();
		expect(onRecalculate).toHaveBeenCalledTimes(1);
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
	});
});
