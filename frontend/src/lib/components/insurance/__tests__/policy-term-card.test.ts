import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { InsuranceTerm, TermPremiumCheck } from '#lib/types/index.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { chooseTermAction, makeTerm as term, settle } from './insurance-fixtures.ts';

const checkTermPremium =
	vi.fn<(policyId: string, termId: string) => Promise<TermPremiumCheck | null>>();
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: {
		checkTermPremium: (policyId: string, termId: string) => checkTermPremium(policyId, termId)
	}
}));

const PolicyTermCard = (await import('../PolicyTermCard.svelte')).default;

beforeEach(() => {
	vi.clearAllMocks();
	checkTermPremium.mockResolvedValue(null);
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

const MONTHLY = term({ id: 't-monthly', monthlyCost: 100, totalCost: null });
const NOTICE =
	"This premium is higher than VROOM calculates from the term's dates and rate (stored $700.00, calculated $600.00). Premiums saved from UTC+13 or UTC+14 before the first VROOM release after 0.2.0 could be one month too high. If yours is, edit the term and enter $600.00. Saving a new premium replaces this term's premium expenses, including their receipts and payer assignments.";

function renderWithCheck(onEditPremium?: (t: InsuranceTerm) => void) {
	return render(PolicyTermCard, {
		props: { term: MONTHLY, isCurrent: true, policyId: 'p1', onEditPremium }
	});
}

describe('PolicyTermCard premium check', () => {
	test('an offered term shows the exact notice and one Edit term button that opens the edit form', async () => {
		checkTermPremium.mockResolvedValue({ stored: 700, recalculated: 600, offer: true });
		const onEditPremium = vi.fn<(t: InsuranceTerm) => void>();
		renderWithCheck(onEditPremium);
		await settle();
		expect(checkTermPremium).toHaveBeenCalledWith('p1', 't-monthly');
		const notice = screen.getByTestId('premium-check');
		expect(notice.textContent?.replace(/\s+/g, ' ').trim()).toBe(`${NOTICE} Edit term`);
		const buttons = within(notice).getAllByRole('button');
		expect(buttons.map(b => b.textContent?.trim())).toEqual(['Edit term']);
		await fireEvent.click(buttons[0] as HTMLElement);
		expect(onEditPremium).toHaveBeenCalledWith(MONTHLY);
	});

	test.each([
		['the server does not offer it', { stored: 700, recalculated: 700, offer: false }],
		[
			'the stored premium is lower but the server does not offer it',
			{
				stored: 600,
				recalculated: 700,
				offer: false
			}
		],
		[
			'the recalculated premium is lower but a covered car is archived',
			{ stored: 700, recalculated: 600, offer: false }
		],
		['the viewer does not own it', null]
	])('no notice when %s', async (_case, result) => {
		checkTermPremium.mockResolvedValue(result);
		renderWithCheck(vi.fn());
		await settle();
		expect(checkTermPremium).toHaveBeenCalledTimes(1);
		expect(screen.queryByTestId('premium-check')).toBeNull();
		expect(screen.queryByText(/This premium is higher/)).toBeNull();
	});

	test('a failed check shows a recoverable error, keeps the card, and retries', async () => {
		checkTermPremium.mockRejectedValueOnce(new ApiError('Service unavailable', 503));
		checkTermPremium.mockResolvedValueOnce({ stored: 700, recalculated: 600, offer: true });
		renderWithCheck(vi.fn());
		await settle();
		const failure = screen.getByTestId('premium-check-error');
		expect(failure).toHaveTextContent("Couldn't check this term's premium");
		expect(screen.queryByTestId('premium-check')).toBeNull();
		expect(screen.getByText('$100.00')).toBeInTheDocument();
		await fireEvent.click(within(failure).getByRole('button', { name: 'Retry' }));
		await settle();
		expect(checkTermPremium).toHaveBeenCalledTimes(2);
		expect(screen.queryByTestId('premium-check-error')).toBeNull();
		expect(screen.getByTestId('premium-check')).toBeInTheDocument();
	});

	test('a card without an edit action does not check', async () => {
		checkTermPremium.mockResolvedValue({ stored: 700, recalculated: 600, offer: true });
		renderWithCheck();
		await settle();
		expect(checkTermPremium).not.toHaveBeenCalled();
		expect(screen.queryByTestId('premium-check')).toBeNull();
	});
});
