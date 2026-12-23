import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/svelte';
import type {
	InsuranceClaim,
	InsurancePolicy,
	InsuranceTerm,
	PaginatedResponse,
	Photo
} from '#lib/types/index.ts';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';
import { termBillingMonths } from '#lib/utils/insurance.ts';
import {
	VEHICLES,
	makePolicy,
	makeTerm,
	photoPage,
	resolveRoute,
	settle
} from '../../components/insurance/__tests__/insurance-fixtures.ts';

vi.mock('$app/navigation', () => ({ snapshot: vi.fn(), goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: resolveRoute }));

const getPoliciesForVehicle = vi.fn<(vehicleId: string) => Promise<InsurancePolicy[]>>();
const getClaims = vi.fn<(policyId: string) => Promise<InsuranceClaim[]>>();
const getEntityDocuments =
	vi.fn<(entityType: string, entityId: string) => Promise<PaginatedResponse<Photo>>>();

vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: {
		getPoliciesForVehicle: (vehicleId: string) => getPoliciesForVehicle(vehicleId),
		getClaims: (policyId: string) => getClaims(policyId),
		getEntityDocuments: (entityType: string, entityId: string) =>
			getEntityDocuments(entityType, entityId),
		getEntityDocumentThumbnailUrl: () => '/thumb',
		deleteTerm: vi.fn(),
		updateClaim: vi.fn(),
		uploadEntityDocument: vi.fn(),
		deleteEntityDocument: vi.fn()
	}
}));

vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getProviders: vi.fn(() => Promise.resolve([])) }
}));

const InsuranceTab = (await import('../../components/insurance/InsuranceTab.svelte')).default;
const PolicySummaryCard = (await import('../../components/insurance/PolicySummaryCard.svelte'))
	.default;
const PolicyCard = (await import('../../components/insurance/PolicyCard.svelte')).default;

const ORIGINAL_TZ = process.env['TZ'];
const UTC_PLUS_13 = 'Etc/GMT-13';
const MONTHLY_ONLY_SHARES = [
	{ vehicleId: 'v1', amount: 420 },
	{ vehicleId: 'v2', amount: 280 }
];
const MONTHLY_ONLY_SHORT_SHARES = [
	{ vehicleId: 'v1', amount: 200 },
	{ vehicleId: 'v2', amount: 200 }
];
const SHORT_SHARES = [
	{ vehicleId: 'v1', amount: 400 },
	{ vehicleId: 'v2', amount: 400 }
];

function savedTerm(): InsuranceTerm {
	return makeTerm({
		startDate: dateOnlyToISO('2025-03-01'),
		endDate: dateOnlyToISO('2025-09-01'),
		totalCost: 1200,
		monthlyCost: null,
		premiumSplit: null,
		premiumShares: [
			{ vehicleId: 'v1', amount: 720 },
			{ vehicleId: 'v2', amount: 480 }
		]
	});
}

function monthlyOnlyTerm(premiumShares: InsuranceTerm['premiumShares']): InsuranceTerm {
	return makeTerm({
		startDate: dateOnlyToISO('2025-03-01'),
		endDate: dateOnlyToISO('2025-09-01'),
		totalCost: null,
		monthlyCost: 100,
		premiumSplit: { method: 'even', vehicleIds: ['v1', 'v2'] },
		premiumShares
	});
}

function savedPolicy(term: InsuranceTerm = savedTerm()): InsurancePolicy {
	return makePolicy({
		vehicleIds: ['v1', 'v2'],
		terms: [term],
		termVehicleCoverage: [
			{ termId: 't1', vehicleId: 'v1' },
			{ termId: 't1', vehicleId: 'v2' }
		]
	});
}

beforeAll(() => {
	process.env['TZ'] = UTC_PLUS_13;
});

beforeEach(() => {
	getClaims.mockResolvedValue([]);
	getEntityDocuments.mockResolvedValue(photoPage([]));
});

afterAll(() => {
	if (ORIGINAL_TZ === undefined) delete process.env['TZ'];
	else process.env['TZ'] = ORIGINAL_TZ;
});

afterEach(() => {
	cleanup();
});

describe('saved term figures read in a UTC+13 zone', () => {
	test('the zone pin puts the saved days on the previous UTC day', () => {
		expect(new Date(2025, 2, 1).getTimezoneOffset()).toBe(-780);
		const term = savedTerm();
		expect(term.startDate.slice(0, 10)).toBe('2025-02-28');
		expect(term.endDate.slice(0, 10)).toBe('2025-08-31');
		expect(termBillingMonths('2025-02-28', '2025-08-31')).toBe(7);
		expect(termBillingMonths(term.startDate, term.endDate)).toBe(6);
	});

	test("the vehicle tab shows the stored total and this car's share over its six local months", async () => {
		getPoliciesForVehicle.mockResolvedValue([savedPolicy()]);
		render(InsuranceTab, { props: { vehicleId: 'v1' } });
		await settle();
		const row = within(screen.getByRole('link', { name: /Acme Mutual/ }));
		expect(row.getByText("This car's share $720.00 · $120.00/mo")).toBeInTheDocument();
		expect(row.getByText('$1,200.00')).toBeInTheDocument();
	});

	test('the insurance list shows the stored total over its six local months', () => {
		render(PolicySummaryCard, { props: { policy: savedPolicy(), vehicleNames: ['Daily'] } });
		const premium = screen.getByText('$1,200.00 per term').closest('p');
		expect(premium).toHaveTextContent('$1,200.00 per term · $200.00/mo');
	});

	test('the insurance list shows a monthly-only term by its typed monthly rate, with no term total', () => {
		const term = monthlyOnlyTerm(MONTHLY_ONLY_SHARES);
		render(PolicySummaryCard, { props: { policy: savedPolicy(term), vehicleNames: ['Daily'] } });
		expect(screen.getByText('$100.00/mo').closest('p')).toHaveTextContent(/^\s*\$100\.00\/mo\s*$/);
		expect(screen.queryByText(/per term/)).not.toBeInTheDocument();
	});

	test("the vehicle tab totals a monthly-only term over six local months and labels this car's booked shares", async () => {
		getPoliciesForVehicle.mockResolvedValue([savedPolicy(monthlyOnlyTerm(MONTHLY_ONLY_SHARES))]);
		render(InsuranceTab, { props: { vehicleId: 'v1' } });
		await settle();
		const row = within(screen.getByRole('link', { name: /Acme Mutual/ }));
		expect(row.getByText('Booked so far for this car $420.00 · $70.00/mo')).toBeInTheDocument();
		expect(row.getByText('$600.00')).toBeInTheDocument();
		expect(row.queryByText('$700.00')).not.toBeInTheDocument();
	});

	test('the policy detail totals a monthly-only term over six local months even when its booked shares sum higher', async () => {
		const policy = savedPolicy(monthlyOnlyTerm(MONTHLY_ONLY_SHARES));
		render(PolicyCard, {
			props: { policy, vehicles: VEHICLES, onEdit: vi.fn(), onRefresh: vi.fn() }
		});
		await settle();
		expect(screen.getByText('Total cost').nextElementSibling).toHaveTextContent('$600.00');
		expect(screen.getByText('Monthly').nextElementSibling).toHaveTextContent('$100.00');
		expect(screen.queryByText(/Premium per vehicle/)).not.toBeInTheDocument();
		const booked = screen.getByText('Booked so far · split evenly')
			.nextElementSibling as HTMLElement;
		expect(within(booked).getByText('$420.00')).toBeInTheDocument();
		expect(within(booked).getByText('$280.00')).toBeInTheDocument();
		expect(within(booked).queryByText(/Not assigned/)).not.toBeInTheDocument();
	});

	test("the vehicle tab keeps a monthly-only term's six local months when its booked shares fall short", async () => {
		getPoliciesForVehicle.mockResolvedValue([
			savedPolicy(monthlyOnlyTerm(MONTHLY_ONLY_SHORT_SHARES))
		]);
		render(InsuranceTab, { props: { vehicleId: 'v1' } });
		await settle();
		const row = within(screen.getByRole('link', { name: /Acme Mutual/ }));
		expect(row.getByText('Booked so far for this car $200.00 · $33.33/mo')).toBeInTheDocument();
		expect(row.getByText('$600.00')).toBeInTheDocument();
	});

	test("the policy detail keeps a monthly-only term's six local months and shows its shares as booked so far", async () => {
		const policy = savedPolicy(monthlyOnlyTerm(MONTHLY_ONLY_SHORT_SHARES));
		render(PolicyCard, {
			props: { policy, vehicles: VEHICLES, onEdit: vi.fn(), onRefresh: vi.fn() }
		});
		await settle();
		expect(screen.getByText('Total cost').nextElementSibling).toHaveTextContent('$600.00');
		expect(screen.getByText('Monthly').nextElementSibling).toHaveTextContent('$100.00');
		const booked = screen.getByText('Booked so far · split evenly')
			.nextElementSibling as HTMLElement;
		expect(within(booked).getAllByText('$200.00')).toHaveLength(2);
		expect(within(booked).queryByText(/Not assigned/)).not.toBeInTheDocument();
	});

	test('the policy detail prices a monthly-only term with no stored premium over six local months', async () => {
		const policy = makePolicy({
			vehicleIds: ['v1'],
			terms: [monthlyOnlyTerm([])],
			termVehicleCoverage: [{ termId: 't1', vehicleId: 'v1' }]
		});
		render(PolicyCard, {
			props: { policy, vehicles: VEHICLES, onEdit: vi.fn(), onRefresh: vi.fn() }
		});
		await settle();
		expect(screen.getByText('Total cost').nextElementSibling).toHaveTextContent('$600.00');
		expect(screen.getByText('Monthly').nextElementSibling).toHaveTextContent('$100.00');
	});

	test('the vehicle tab keeps the stored total and names the premium not assigned to a vehicle', async () => {
		const term = {
			...savedTerm(),
			premiumSplit: { method: 'even' as const, vehicleIds: ['v1', 'v2'] },
			premiumShares: SHORT_SHARES
		};
		getPoliciesForVehicle.mockResolvedValue([savedPolicy(term)]);
		render(InsuranceTab, { props: { vehicleId: 'v1' } });
		await settle();
		const row = within(screen.getByRole('link', { name: /Acme Mutual/ }));
		expect(
			row.getByText("This car's share $400.00 · $66.67/mo · Not assigned to a vehicle: $400.00")
		).toBeInTheDocument();
		expect(row.getByText('$1,200.00')).toBeInTheDocument();
	});

	test('the vehicle tab names the premium left when only some covered cars have a share', async () => {
		const term = {
			...savedTerm(),
			premiumSplit: { method: 'even' as const, vehicleIds: ['v1', 'v2'] },
			premiumShares: [{ vehicleId: 'v1', amount: 600 }]
		};
		getPoliciesForVehicle.mockResolvedValue([savedPolicy(term)]);
		render(InsuranceTab, { props: { vehicleId: 'v1' } });
		await settle();
		const row = within(screen.getByRole('link', { name: /Acme Mutual/ }));
		expect(
			row.getByText("This car's share $600.00 · $100.00/mo · Not assigned to a vehicle: $600.00")
		).toBeInTheDocument();
		expect(row.getByText('$1,200.00')).toBeInTheDocument();
	});

	test('the policy detail keeps the stored total and stored shares, with a remainder row so they add up', async () => {
		const term = {
			...savedTerm(),
			premiumSplit: { method: 'even' as const, vehicleIds: ['v1', 'v2'] },
			premiumShares: SHORT_SHARES
		};
		render(PolicyCard, {
			props: { policy: savedPolicy(term), vehicles: VEHICLES, onEdit: vi.fn(), onRefresh: vi.fn() }
		});
		await settle();
		expect(screen.getByText('Total cost').nextElementSibling).toHaveTextContent('$1,200.00');
		expect(screen.getByText('Premium per vehicle · split evenly')).toBeInTheDocument();
		const shares = screen.getByText(/Premium per vehicle/).nextElementSibling as HTMLElement;
		const rows = within(shares).getAllByRole('listitem');
		expect(rows.map(r => r.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
			'Daily $400.00',
			'2019 Honda Civic $400.00',
			'Not assigned to a vehicle $400.00'
		]);
		expect(within(shares).queryByText(/incomplete|Split recorded/)).not.toBeInTheDocument();
	});

	test('the policy detail shows the remainder when only some covered cars have a share', async () => {
		const term = {
			...savedTerm(),
			premiumSplit: { method: 'even' as const, vehicleIds: ['v1', 'v2'] },
			premiumShares: [{ vehicleId: 'v1', amount: 600 }]
		};
		render(PolicyCard, {
			props: { policy: savedPolicy(term), vehicles: VEHICLES, onEdit: vi.fn(), onRefresh: vi.fn() }
		});
		await settle();
		expect(screen.getByText('Total cost').nextElementSibling).toHaveTextContent('$1,200.00');
		const shares = screen.getByText(/Premium per vehicle/).nextElementSibling as HTMLElement;
		const rows = within(shares).getAllByRole('listitem');
		expect(rows.map(r => r.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
			'Daily $600.00',
			'Not assigned to a vehicle $600.00'
		]);
	});

	test('the vehicle tab and policy detail show the remainder when only one covered car survives', async () => {
		const term = { ...savedTerm(), premiumShares: [{ vehicleId: 'v1', amount: 600 }] };
		const policy = makePolicy({
			vehicleIds: ['v1'],
			terms: [term],
			termVehicleCoverage: [{ termId: 't1', vehicleId: 'v1' }]
		});
		getPoliciesForVehicle.mockResolvedValue([policy]);
		render(InsuranceTab, { props: { vehicleId: 'v1' } });
		await settle();
		const row = within(screen.getByRole('link', { name: /Acme Mutual/ }));
		expect(
			row.getByText("This car's share $600.00 · $100.00/mo · Not assigned to a vehicle: $600.00")
		).toBeInTheDocument();
		cleanup();

		render(PolicyCard, {
			props: { policy, vehicles: VEHICLES, onEdit: vi.fn(), onRefresh: vi.fn() }
		});
		await settle();
		expect(screen.getByText('Total cost').nextElementSibling).toHaveTextContent('$1,200.00');
		const shares = screen.getByText('Premium per vehicle · split evenly')
			.nextElementSibling as HTMLElement;
		const rows = within(shares).getAllByRole('listitem');
		expect(rows.map(r => r.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
			'Daily $600.00',
			'Not assigned to a vehicle $600.00'
		]);
	});

	test('the policy detail shows the stored total, its monthly figure and the shares that add up to it', async () => {
		render(PolicyCard, {
			props: { policy: savedPolicy(), vehicles: VEHICLES, onEdit: vi.fn(), onRefresh: vi.fn() }
		});
		await settle();
		expect(screen.getByText('Total cost').nextElementSibling).toHaveTextContent('$1,200.00');
		expect(screen.getByText('Monthly').nextElementSibling).toHaveTextContent('$200.00');
		const shares = screen.getByText(/Premium per vehicle/).nextElementSibling as HTMLElement;
		expect(within(shares).getByText('$720.00')).toBeInTheDocument();
		expect(within(shares).getByText('$480.00')).toBeInTheDocument();
		expect(within(shares).queryByText(/Not assigned/)).not.toBeInTheDocument();
	});
});
