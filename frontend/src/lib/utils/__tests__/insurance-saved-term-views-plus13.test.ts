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

function savedPolicy(): InsurancePolicy {
	return makePolicy({
		vehicleIds: ['v1', 'v2'],
		terms: [savedTerm()],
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
		expect(screen.getByText('$200.00/mo')).toBeInTheDocument();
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
	});
});
