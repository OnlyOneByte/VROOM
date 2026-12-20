import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import type { InsurancePolicy, InsuranceTerm, Vehicle } from '#lib/types/index.ts';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import { fakePage } from './fake-page.svelte.ts';

interface PolicyCardProps {
	policy: InsurancePolicy;
	onEdit: (policy: InsurancePolicy) => void;
	onRefresh: () => Promise<void>;
	returnTo?: string;
}

const { goto, getPolicy, getVehicles, confirmCarriedOver, notifyError, policyCard } = vi.hoisted(
	() => ({
		goto: vi.fn<(url: string) => Promise<void>>(),
		getPolicy: vi.fn<(id: string) => Promise<InsurancePolicy>>(),
		getVehicles: vi.fn<() => Promise<Vehicle[]>>(),
		confirmCarriedOver: vi.fn<(id: string) => Promise<InsurancePolicy>>(),
		notifyError: vi.fn<(error: unknown, context?: string) => void>(),
		policyCard: { latest: null as PolicyCardProps | null }
	})
);

vi.mock('$app/navigation', () => ({ goto: (url: string) => goto(url) }));
vi.mock('$app/state', () => ({
	get page() {
		return fakePage;
	}
}));
vi.mock('#lib/utils/error-handling.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/utils/error-handling.ts')>()),
	handleErrorWithNotification: (error: unknown, context?: string) => notifyError(error, context)
}));
vi.mock('$app/paths', () => ({
	resolve: (path: string, params?: Record<string, string>) =>
		params ? path.replace(/\[(\w+)\]/g, (_m, key: string) => params[key] ?? '') : path
}));
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: {
		getPolicy: (id: string) => getPolicy(id),
		confirmCarriedOverCoverages: (id: string) => confirmCarriedOver(id)
	}
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => getVehicles() }
}));
vi.mock('#lib/components/insurance/PolicyCard.svelte', () => ({
	default: (_anchor: unknown, props: PolicyCardProps) => {
		policyCard.latest = props;
	}
}));

const Page = (await import('../+page.svelte')).default;

function vehicle(id: string, nickname: string): Vehicle {
	return {
		id,
		nickname,
		make: 'Honda',
		model: 'Civic',
		year: 2021,
		vehicleType: 'gas',
		trackFuel: true,
		trackCharging: false,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z'
	};
}

const term: InsuranceTerm = {
	id: 't1',
	policyId: 'p1',
	startDate: '2026-01-01',
	endDate: '2099-01-01',
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z',
	totalCost: 1200,
	premiumShares: [
		{ vehicleId: 'v1', amount: 700 },
		{ vehicleId: 'v2', amount: 500 }
	],
	vehicles: [
		{ vehicleId: 'v1', premiumAmount: 700, addedOn: null, removedOn: null },
		{ vehicleId: 'v2', premiumAmount: 500, addedOn: null, removedOn: null }
	],
	coverages: [
		{
			id: 'c1',
			vehicleId: null,
			code: 'bi',
			label: null,
			limitPerPerson: 100000,
			limitPerAccident: 300000,
			limitAmount: null,
			limitPerDay: null,
			deductible: null,
			fromBefore: false
		},
		{
			id: 'c2',
			vehicleId: 'v1',
			code: 'collision',
			label: null,
			limitPerPerson: null,
			limitPerAccident: null,
			limitAmount: null,
			limitPerDay: null,
			deductible: 500,
			fromBefore: false
		}
	]
};

function policy(overrides: Partial<InsurancePolicy> = {}): InsurancePolicy {
	return {
		id: 'p1',
		company: 'Acme Mutual',
		isActive: true,
		vehicleIds: ['v1', 'v2'],
		terms: [term],
		termVehicleCoverage: [],
		claimsPhone: '1 (800) 555-0100',
		roadsidePhone: null,
		agentName: 'Pat',
		agentPhone: '555-0199',
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		...overrides
	};
}

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

async function mount() {
	render(Page);
	await settle();
}

function carriedOverTerm(): InsuranceTerm {
	const legacy = {
		vehicleId: null,
		code: 'other',
		limitPerPerson: null,
		limitPerAccident: null,
		limitPerDay: null,
		fromBefore: true
	};
	return {
		...term,
		coverages: [
			...(term.coverages ?? []),
			{
				...legacy,
				id: 'd',
				label: 'Deductible (from before)',
				limitAmount: null,
				deductible: 500
			},
			{
				...legacy,
				id: 'l',
				label: 'Coverage limit (from before)',
				limitAmount: 100000,
				deductible: null
			}
		]
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	fakePage.params = { id: 'p1' };
	policyCard.latest = null;
	goto.mockResolvedValue();
	getPolicy.mockResolvedValue(policy());
	getVehicles.mockResolvedValue([vehicle('v1', 'Daily'), vehicle('v2', 'Weekend')]);
});

afterEach(() => {
	cleanup();
});

describe('policy page', () => {
	test('loads the policy from the address and titles the page with its company', async () => {
		await mount();
		expect(getPolicy).toHaveBeenCalledWith('p1');
		expect(screen.getByRole('heading', { level: 1, name: 'Acme Mutual' })).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Back to insurance' })).toHaveAttribute(
			'href',
			'/insurance'
		);
	});

	test('offers a call link for each saved number and skips missing ones', async () => {
		await mount();
		const calls = within(screen.getByRole('navigation', { name: 'Call' }));
		expect(calls.getByRole('link', { name: 'Claims' })).toHaveAttribute('href', 'tel:18005550100');
		expect(calls.getByRole('link', { name: 'Agent · Pat' })).toHaveAttribute('href', 'tel:5550199');
		expect(calls.queryByRole('link', { name: 'Roadside' })).toBeNull();
	});

	test('dials the number before an extension and skips numbers with no digits', async () => {
		getPolicy.mockResolvedValue(
			policy({ claimsPhone: 'call the app', agentPhone: '(555) 0199 ext. 42' })
		);
		await mount();
		const calls = within(screen.getByRole('navigation', { name: 'Call' }));
		expect(calls.getByRole('link', { name: 'Agent · Pat' })).toHaveAttribute('href', 'tel:5550199');
		expect(calls.queryByRole('link', { name: 'Claims' })).toBeNull();
	});

	test('shows no call row when the policy has no numbers', async () => {
		getPolicy.mockResolvedValue(policy({ claimsPhone: null, agentPhone: null }));
		await mount();
		expect(screen.queryByRole('navigation', { name: 'Call' })).toBeNull();
	});

	test('lists coverages with a column per car and its premium share', async () => {
		await mount();
		const table = screen.getByRole('table', { name: 'Coverage' });
		const headers = within(table)
			.getAllByRole('columnheader')
			.map(h => h.textContent?.replace(/\s+/g, ' ').trim());
		expect(headers).toEqual(['Coverage', 'All cars', 'Daily $700.00', 'Weekend $500.00']);
		const collision = within(table).getByRole('row', { name: /Collision/ });
		expect(collision).toHaveTextContent('$500.00 deductible');
		expect(collision).toHaveTextContent('Not covered');
		const injury = within(table).getByRole('row', { name: /Bodily injury/ });
		expect(within(injury).getAllByText('Same')).toHaveLength(2);
	});

	test('keeps a car removed later in the term and drops one already removed', async () => {
		const cars = [
			{ vehicleId: 'v1', premiumAmount: 700, addedOn: null, removedOn: '2099-01-01' },
			{ vehicleId: 'v2', premiumAmount: 500, addedOn: null, removedOn: '2020-01-01' }
		];
		getPolicy.mockResolvedValue(policy({ terms: [{ ...term, vehicles: cars }] }));
		await mount();
		const headers = within(screen.getByRole('table', { name: 'Coverage' }))
			.getAllByRole('columnheader')
			.map(h => h.textContent?.replace(/\s+/g, ' ').trim());
		expect(headers).toEqual(['Coverage', 'All cars', 'Daily $700.00']);
	});

	test('a term with no cars, coverages or shares shows the card without a table', async () => {
		const bare: InsuranceTerm = {
			id: 't1',
			policyId: 'p1',
			startDate: '2026-01-01',
			endDate: '2099-01-01',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		};
		getPolicy.mockResolvedValue(policy({ terms: [bare] }));
		await mount();
		expect(policyCard.latest?.policy.id).toBe('p1');
		expect(screen.queryByRole('table')).toBeNull();
	});

	test('editing from the card opens the edit page and returns here', async () => {
		await mount();
		expect(policyCard.latest?.returnTo).toBe('/insurance/p1');
		policyCard.latest?.onEdit(policy());
		expect(goto).toHaveBeenCalledWith('/insurance/p1/edit?returnTo=%2Finsurance%2Fp1');
	});

	test('a load failure shows an inline error and Retry loads again', async () => {
		getPolicy.mockRejectedValueOnce(new ApiError('Gateway timeout', 504));
		await mount();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
		expect(getPolicy).toHaveBeenCalledTimes(2);
		expect(policyCard.latest?.policy.id).toBe('p1');
	});

	test('moving to another policy loads it, and a late reply for the old one is ignored', async () => {
		let answerOld: (p: InsurancePolicy) => void = () => {};
		getPolicy.mockImplementation(id =>
			id === 'p1'
				? new Promise(r => (answerOld = r))
				: Promise.resolve(policy({ id: 'p2', company: 'Bay Insurance' }))
		);
		render(Page);
		await settle();

		fakePage.params = { id: 'p2' };
		await settle();
		answerOld(policy());
		await settle();

		expect(getPolicy.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2']);
		expect(screen.getByRole('heading', { level: 1, name: 'Bay Insurance' })).toBeInTheDocument();
		expect(policyCard.latest?.policy.id).toBe('p2');
	});
});

describe('coverage carried over from the old fields', () => {
	test('asks once, and confirming saves and hides the prompt', async () => {
		getPolicy.mockResolvedValue(policy({ terms: [carriedOverTerm()] }));
		confirmCarriedOver.mockResolvedValue(policy());
		await mount();

		const prompt = await screen.findByRole('note');
		expect(prompt).toHaveTextContent('Check the coverage we carried over');
		expect(prompt).toHaveTextContent('$500.00 deductible · up to $100,000.00');

		await fireEvent.click(within(prompt).getByRole('button', { name: 'Looks right' }));
		await settle();
		expect(confirmCarriedOver).toHaveBeenCalledWith('p1');
		expect(screen.queryByRole('note')).toBeNull();
	});

	test('a failed confirm keeps the prompt and reports the error', async () => {
		getPolicy.mockResolvedValue(policy({ terms: [carriedOverTerm()] }));
		confirmCarriedOver.mockRejectedValue(new ApiError('Gateway timeout', 504));
		await mount();

		await fireEvent.click(await screen.findByRole('button', { name: 'Looks right' }));
		await settle();
		expect(notifyError).toHaveBeenCalledWith(expect.any(ApiError), "Couldn't confirm the coverage");
		expect(screen.getByRole('button', { name: 'Looks right' })).toBeEnabled();
	});

	test('a confirm that answers after moving to another policy is ignored', async () => {
		let answerConfirm: (p: InsurancePolicy) => void = () => {};
		getPolicy.mockImplementation(id =>
			Promise.resolve(
				id === 'p1'
					? policy({ terms: [carriedOverTerm()] })
					: policy({ id: 'p2', company: 'Bay Insurance' })
			)
		);
		confirmCarriedOver.mockImplementation(() => new Promise(r => (answerConfirm = r)));
		await mount();

		await fireEvent.click(await screen.findByRole('button', { name: 'Looks right' }));
		fakePage.params = { id: 'p2' };
		await settle();
		answerConfirm(policy());
		await settle();

		expect(screen.getByRole('heading', { level: 1, name: 'Bay Insurance' })).toBeInTheDocument();
		expect(policyCard.latest?.policy.id).toBe('p2');
	});

	test('Edit term opens the latest term and returns here', async () => {
		getPolicy.mockResolvedValue(policy({ terms: [carriedOverTerm()] }));
		await mount();
		await fireEvent.click(await screen.findByRole('button', { name: 'Edit term' }));
		expect(goto).toHaveBeenCalledWith('/insurance/p1/terms/t1/edit?returnTo=%2Finsurance%2Fp1');
	});

	test('no prompt once nothing is carried over', async () => {
		await mount();
		expect(screen.queryByRole('note')).toBeNull();
	});
});
