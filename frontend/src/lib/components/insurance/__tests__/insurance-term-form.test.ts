import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { hasPendingSave } from '#lib/utils/pending-saves.ts';
import type {
	CreateTermRequest,
	InsurancePolicy,
	InsuranceTerm,
	TermPremiumCheck,
	UpdateTermRequest,
	Vehicle
} from '#lib/types/index.ts';
import { useSettingsCurrency, dateOnlyToISO, formatCurrency } from '#lib/utils/formatters.ts';
import { VEHICLES, makePolicy, makeTerm, settle } from './insurance-fixtures.ts';
import {
	ApiError,
	SERVER_FAILURE_MESSAGE,
	UNEXPECTED_FAILURE_MESSAGE
} from '#lib/utils/error-handling.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';

const currency = vi.hoisted(() => ({ unit: 'USD' }));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		get settings() {
			return { currencyUnit: currency.unit };
		}
	}
}));

useSettingsCurrency(() => settingsStore.settings?.currencyUnit);

const gotoDynamic = vi.fn<(url: string) => void>();
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic: (url: string) => gotoDynamic(url) }));

const showError = vi.fn<(message: string) => void>();
const showSuccess = vi.fn<(message: string) => void>();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: {
		showError: (message: string) => showError(message),
		showSuccess: (message: string) => showSuccess(message)
	}
}));

const getVehicles = vi.fn<() => Promise<Vehicle[]>>();
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => getVehicles() }
}));

const getPolicy = vi.fn<(id: string) => Promise<InsurancePolicy>>();
const addTerm = vi.fn<(policyId: string, term: CreateTermRequest) => Promise<InsurancePolicy>>();
const updateTerm =
	vi.fn<(policyId: string, termId: string, term: UpdateTermRequest) => Promise<InsurancePolicy>>();
const checkTermPremium =
	vi.fn<(policyId: string, term: InsuranceTerm) => Promise<TermPremiumCheck | null>>();
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: {
		getPolicy: (id: string) => getPolicy(id),
		checkTermPremium: (policyId: string, term: InsuranceTerm) => checkTermPremium(policyId, term),
		addTerm: (policyId: string, term: CreateTermRequest) => addTerm(policyId, term),
		updateTerm: (policyId: string, termId: string, term: UpdateTermRequest) =>
			updateTerm(policyId, termId, term)
	}
}));

vi.mock('#lib/components/common/date-picker.svelte', async () => ({
	default: (await import('./DatePickerStub.svelte')).default
}));

const InsuranceTermForm = (await import('../form/InsuranceTermForm.svelte')).default;

const MONTHLY_PREMIUM_COPY =
	"The premium is the monthly cost for each billed month of the term. Choose Fixed $ or % to set each vehicle's share.";

type StoredShares = NonNullable<InsuranceTerm['premiumShares']>;

const keptPremiumNote = () => screen.queryByTestId('kept-premium-note');

const TERM_BILLING_CASES = JSON.parse(
	readFileSync(
		resolve(
			dirname(fileURLToPath(import.meta.url)),
			'../../../utils/__tests__/fixtures/term-billing-cases.json'
		),
		'utf8'
	)
) as {
	zone: string;
	start: string;
	end: string;
	monthlyCost: number;
	months: number;
	total: number;
	allocations: number[];
}[];

const splitRowText = (name: string) =>
	screen.getAllByText(name).at(-1)?.parentElement?.textContent?.replace(/\s+/g, ' ').trim();

const FULL_TERM = makeTerm({
	id: 't1',
	startDate: dateOnlyToISO('2025-06-01'),
	endDate: dateOnlyToISO('2026-06-01'),
	policyNumber: 'POL-1',
	coverageDescription: 'Comprehensive',
	deductibleAmount: 500,
	coverageLimit: 50000,
	agentName: 'Sam',
	agentPhone: '555-0101',
	agentEmail: 'sam@example.com',
	totalCost: 1200,
	monthlyCost: 100,
	premiumFrequency: 'Annual',
	paymentAmount: 1200
});

const POLICY = makePolicy({
	id: 'p1',
	company: 'Acme Mutual',
	vehicleIds: ['v1', 'v2'],
	terms: [FULL_TERM],
	termVehicleCoverage: [
		{ termId: 't1', vehicleId: 'v2' },
		{ termId: 'other', vehicleId: 'v1' }
	]
});

async function mount(props: Record<string, unknown> = {}) {
	const result = render(InsuranceTermForm, { props: { policyId: 'p1', ...props } });
	await settle();
	return result;
}

function field(id: string): HTMLInputElement | HTMLTextAreaElement {
	const el = document.getElementById(id);
	if (!el) throw new Error(`missing field #${id}`);
	return el as HTMLInputElement | HTMLTextAreaElement;
}

async function type(id: string, value: string) {
	await fireEvent.input(field(id), { target: { value } });
}

async function clickSave(name: RegExp = /Save term/) {
	await fireEvent.click(screen.getByRole('button', { name }));
	await settle();
}

async function fillDatesAndVehicle() {
	await type('start-date', '2026-07-01');
	await type('end-date', '2027-07-01');
	await fireEvent.click(screen.getByRole('checkbox', { name: 'Daily' }));
}

beforeEach(() => {
	vi.clearAllMocks();
	getVehicles.mockResolvedValue(VEHICLES);
	getPolicy.mockResolvedValue(POLICY);
	addTerm.mockResolvedValue(POLICY);
	updateTerm.mockResolvedValue(POLICY);
});

afterEach(() => {
	cleanup();
	currency.unit = 'USD';
});

describe('InsuranceTermForm amount inputs follow the currency', () => {
	const amountIds = [
		'total-cost',
		'monthly-cost',
		'payment-amount',
		'deductible',
		'coverage-limit'
	];

	test('a JPY user steps every amount in whole yen', async () => {
		currency.unit = 'JPY';
		await mount();
		for (const id of amountIds) expect(field(id)).toHaveAttribute('step', '1');
	});

	test('a USD user keeps the cents step', async () => {
		await mount();
		for (const id of amountIds) expect(field(id)).toHaveAttribute('step', '0.01');
	});
});

describe('InsuranceTermForm add mode', () => {
	test('Save and Cancel sit in a sticky bar on phones and a plain row from lg, with a plain Save term', async () => {
		await mount();
		const save = screen.getByRole('button', { name: /Save term/ });
		expect(save.closest('.fixed')).toBeNull();
		expect(save.closest('form')).toBeNull();
		const bar = save.closest('[data-slot="form-action-bar"]');
		expect(bar).toHaveClass('sticky', 'bottom-0', 'border-t', 'lg:static', 'short:static');
		expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
		expect(save.className).not.toMatch(/shadow-lg|shadow-2xl|hover:scale/);
	});

	test('shows the add title with the policy company and empty fields', async () => {
		await mount();
		expect(getPolicy).toHaveBeenCalledWith('p1');
		expect(screen.getByRole('heading', { name: 'Add term' })).toBeInTheDocument();
		expect(screen.getByText('Acme Mutual')).toBeInTheDocument();
		expect(field('start-date')).toHaveValue('');
		expect(field('policy-number')).toHaveValue('');
		expect(screen.getByRole('checkbox', { name: 'Daily' })).toHaveAttribute(
			'aria-checked',
			'false'
		);
	});

	test('shows the empty-vehicle hint when the user has no vehicles', async () => {
		getVehicles.mockResolvedValue([]);
		await mount();
		expect(
			screen.getByText('Add a vehicle first to cover it under this term.')
		).toBeInTheDocument();
		expect(screen.queryByRole('checkbox')).toBeNull();
	});

	test('submitting an empty form flags dates and vehicles and sends nothing', async () => {
		await mount();
		await clickSave();
		expect(screen.getByText('Start date is required')).toBeInTheDocument();
		expect(screen.getByText('End date is required')).toBeInTheDocument();
		expect(screen.getByText('At least one vehicle is required')).toBeInTheDocument();
		expect(addTerm).not.toHaveBeenCalled();
	});

	test('the even split preview lists vehicles in the order they were ticked, as the saved split does', async () => {
		await mount();
		await type('start-date', '2026-07-01');
		await type('end-date', '2027-07-01');
		await fireEvent.click(screen.getByRole('checkbox', { name: '2019 Honda Civic' }));
		await fireEvent.click(screen.getByRole('checkbox', { name: 'Daily' }));
		await type('total-cost', '10.01');
		await splitFieldLoaded();

		const rowText = (name: string) =>
			screen.getAllByText(name).at(-1)?.parentElement?.textContent?.replace(/\s+/g, ' ').trim();
		expect(rowText('2019 Honda Civic')).toBe('2019 Honda Civic $5.01');
		expect(rowText('Daily')).toBe('Daily $5.00');

		await clickSave();
		expect(addTerm.mock.calls[0]?.[1].vehicleCoverage?.vehicleIds).toEqual(['v2', 'v1']);
	});

	test('splits the premium evenly unless another method is chosen', async () => {
		await mount();
		await fillDatesAndVehicle();
		await fireEvent.click(screen.getByRole('checkbox', { name: '2019 Honda Civic' }));
		await type('total-cost', '1000');
		await splitFieldLoaded();

		expect(
			screen.getByText(
				'If your insurer quotes each vehicle separately, choose Fixed $ and enter each amount.'
			)
		).toBeInTheDocument();
		const rowText = (name: string) =>
			screen.getAllByText(name).at(-1)?.parentElement?.textContent?.replace(/\s+/g, ' ').trim();
		expect(rowText('Daily')).toBe('Daily $500.00');
		expect(rowText('2019 Honda Civic')).toBe('2019 Honda Civic $500.00');

		await clickSave();
		expect(addTerm.mock.calls[0]?.[1].vehicleCoverage).toStrictEqual({ vehicleIds: ['v1', 'v2'] });
		expect(addTerm.mock.calls[0]?.[1].splitConfig).toStrictEqual({
			method: 'even',
			vehicleIds: ['v1', 'v2']
		});
	});

	test('saves a Fixed $ split and refuses one that misses the premium', async () => {
		await mount();
		await fillDatesAndVehicle();
		await fireEvent.click(screen.getByRole('checkbox', { name: '2019 Honda Civic' }));
		await type('total-cost', '1000');
		await splitFieldLoaded();
		await fireEvent.click(screen.getByRole('button', { name: 'Fixed $' }));
		await fireEvent.input(screen.getByRole('spinbutton', { name: 'Amount for Daily' }), {
			target: { value: '700' }
		});
		await fireEvent.input(screen.getByRole('spinbutton', { name: 'Amount for 2019 Honda Civic' }), {
			target: { value: '200' }
		});

		await clickSave();
		expect(screen.getByText('Split amounts must total the premium')).toBeInTheDocument();
		expect(addTerm).not.toHaveBeenCalled();

		await fireEvent.input(screen.getByRole('spinbutton', { name: 'Amount for 2019 Honda Civic' }), {
			target: { value: '300' }
		});
		await clickSave();
		expect(addTerm.mock.calls[0]?.[1].splitConfig).toStrictEqual({
			method: 'absolute',
			allocations: [
				{ vehicleId: 'v1', amount: 700 },
				{ vehicleId: 'v2', amount: 300 }
			]
		});
	});

	test('saves a % split', async () => {
		await mount();
		await fillDatesAndVehicle();
		await fireEvent.click(screen.getByRole('checkbox', { name: '2019 Honda Civic' }));
		await type('total-cost', '1000');
		await splitFieldLoaded();
		await fireEvent.click(screen.getByRole('button', { name: '%' }));
		await fireEvent.input(screen.getByRole('spinbutton', { name: 'Percentage for Daily' }), {
			target: { value: '80' }
		});
		await fireEvent.input(
			screen.getByRole('spinbutton', { name: 'Percentage for 2019 Honda Civic' }),
			{ target: { value: '20' } }
		);
		await clickSave();
		expect(addTerm.mock.calls[0]?.[1].splitConfig).toStrictEqual({
			method: 'percentage',
			allocations: [
				{ vehicleId: 'v1', percentage: 80 },
				{ vehicleId: 'v2', percentage: 20 }
			]
		});
	});

	describe.each(TERM_BILLING_CASES)(
		'typed in $zone, $monthlyCost a month from $start to $end',
		({ zone, start, end, monthlyCost, months, total, allocations }) => {
			const originalZone = process.env['TZ'];
			beforeAll(() => {
				process.env['TZ'] = zone;
			});
			afterAll(() => {
				if (originalZone === undefined) delete process.env['TZ'];
				else process.env['TZ'] = originalZone;
			});

			test(`bills ${months} months and accepts the fixture's split of the ${total} premium`, async () => {
				await mount();
				await type('start-date', start);
				await type('end-date', end);
				await fireEvent.click(screen.getByRole('checkbox', { name: 'Daily' }));
				await fireEvent.click(screen.getByRole('checkbox', { name: '2019 Honda Civic' }));
				await type('monthly-cost', String(monthlyCost));
				await splitFieldLoaded();
				await fireEvent.click(screen.getByRole('button', { name: 'Fixed $' }));
				await fireEvent.input(screen.getByRole('spinbutton', { name: 'Amount for Daily' }), {
					target: { value: String(allocations[0]) }
				});
				await fireEvent.input(
					screen.getByRole('spinbutton', { name: 'Amount for 2019 Honda Civic' }),
					{ target: { value: String(allocations[1]) } }
				);
				expect(
					screen.getByText(`${formatCurrency(total)} / ${formatCurrency(total)}`)
				).toBeInTheDocument();
				expect(total).toBe(monthlyCost * months);

				await clickSave();
				expect(screen.queryByText('Split amounts must total the premium')).toBeNull();
				expect(addTerm.mock.calls[0]?.[1]).toMatchObject({
					startDate: dateOnlyToISO(start),
					endDate: dateOnlyToISO(end),
					monthlyCost,
					splitConfig: {
						method: 'absolute',
						allocations: [
							{ vehicleId: 'v1', amount: allocations[0] },
							{ vehicleId: 'v2', amount: allocations[1] }
						]
					}
				});
			});
		}
	);

	test('a monthly-only term previews the monthly cost times its billed months, as the API charges', async () => {
		await mount();
		await type('start-date', '2026-07-01');
		await type('end-date', '2027-01-01');
		await fireEvent.click(screen.getByRole('checkbox', { name: '2019 Honda Civic' }));
		await fireEvent.click(screen.getByRole('checkbox', { name: 'Daily' }));
		await type('monthly-cost', '100.01');
		await splitFieldLoaded();

		expect(
			screen.getByText(
				"The premium is the monthly cost for each billed month of the term. Choose Fixed $ or % to set each vehicle's share."
			)
		).toBeInTheDocument();
		const rowText = (name: string) =>
			screen.getAllByText(name).at(-1)?.parentElement?.textContent?.replace(/\s+/g, ' ').trim();
		expect(rowText('2019 Honda Civic')).toBe('2019 Honda Civic $300.03');
		expect(rowText('Daily')).toBe('Daily $300.03');
		expect(screen.getByText('$600.06')).toBeInTheDocument();
	});

	test('rejects an end date that is not after the start date', async () => {
		await mount();
		await type('start-date', '2026-07-01');
		await type('end-date', '2026-06-30');
		await fireEvent.click(screen.getByRole('checkbox', { name: 'Daily' }));
		await clickSave();
		expect(screen.getByText('End date must be after start date')).toBeInTheDocument();
		expect(addTerm).not.toHaveBeenCalled();
	});

	test('rejects negative or non-positive amounts field by field', async () => {
		await mount();
		await fillDatesAndVehicle();
		await type('deductible', '-1');
		await type('coverage-limit', '-1');
		await type('total-cost', '-1');
		await type('monthly-cost', '-1');
		await type('payment-amount', '-1');
		await clickSave();
		expect(screen.getAllByText('Must be positive')).toHaveLength(2);
		expect(screen.getAllByText('Must be non-negative')).toHaveLength(3);
		expect(field('monthly-cost')).toHaveAttribute('aria-invalid', 'true');
		expect(field('payment-amount')).toHaveAttribute('aria-invalid', 'true');
		expect(addTerm).not.toHaveBeenCalled();
	});

	test('omits blank optional fields from the new term', async () => {
		await mount({ returnTo: '/insurance/p1' });
		await fillDatesAndVehicle();
		await clickSave();
		expect(addTerm).toHaveBeenCalledWith('p1', {
			startDate: dateOnlyToISO('2026-07-01'),
			endDate: dateOnlyToISO('2027-07-01'),
			vehicleCoverage: { vehicleIds: ['v1'] },
			splitConfig: { method: 'even', vehicleIds: ['v1'] }
		});
		expect(showSuccess).toHaveBeenCalledWith('Term added successfully');
		expect(gotoDynamic).toHaveBeenCalledWith('/insurance/p1');
	});

	test('sends entered text trimmed and entered costs as typed', async () => {
		await mount();
		await fillDatesAndVehicle();
		await type('policy-number', ' N-7 ');
		await type('coverage-desc', ' Liability ');
		await type('deductible', '250');
		await type('coverage-limit', '25000');
		await type('agent-name', ' Kim ');
		await type('agent-phone', ' 555 ');
		await type('agent-email', ' kim@example.com ');
		await type('total-cost', '999.99');
		await type('monthly-cost', '83.33');
		await type('payment-amount', '499.5');
		await clickSave();
		expect(addTerm.mock.calls[0]?.[1]).toEqual({
			startDate: dateOnlyToISO('2026-07-01'),
			endDate: dateOnlyToISO('2027-07-01'),
			policyNumber: 'N-7',
			coverageDescription: 'Liability',
			deductibleAmount: 250,
			coverageLimit: 25000,
			agentName: 'Kim',
			agentPhone: '555',
			agentEmail: 'kim@example.com',
			totalCost: 999.99,
			monthlyCost: 83.33,
			paymentAmount: 499.5,
			vehicleCoverage: { vehicleIds: ['v1'] },
			splitConfig: { method: 'even', vehicleIds: ['v1'] }
		});
	});

	test('toggling a vehicle twice leaves it uncovered', async () => {
		await mount();
		const daily = screen.getByRole('checkbox', { name: 'Daily' });
		await fireEvent.click(daily);
		expect(daily).toHaveAttribute('aria-checked', 'true');
		await fireEvent.click(daily);
		expect(daily).toHaveAttribute('aria-checked', 'false');
	});

	test('an add failure reports the API message and stays on the form', async () => {
		addTerm.mockRejectedValue(new ApiError('This term overlaps another term', 409));
		await mount();
		await fillDatesAndVehicle();
		await clickSave();
		expect(showError).toHaveBeenCalledWith(
			"Couldn't add the term. This term overlaps another term."
		);
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test('a non-Error add failure is reported as unknown', async () => {
		addTerm.mockRejectedValue('nope');
		await mount();
		await fillDatesAndVehicle();
		await clickSave();
		expect(showError).toHaveBeenCalledWith(`Couldn't add the term. ${UNEXPECTED_FAILURE_MESSAGE}`);
	});

	test('the save button shows a saving state while the request is pending', async () => {
		addTerm.mockReturnValue(new Promise(() => {}));
		await mount();
		await fillDatesAndVehicle();
		await clickSave();
		expect(screen.getByRole('button', { name: /Saving/ })).toBeDisabled();
		expect(screen.getByRole('button', { name: /Cancel/ })).toBeDisabled();
	});

	test('a save in flight counts as unsaved changes until the form closes', async () => {
		addTerm.mockReturnValue(new Promise(() => {}));
		const { unmount } = await mount();
		await fillDatesAndVehicle();
		expect(hasPendingSave()).toBe(false);

		await clickSave();

		expect(hasPendingSave()).toBe(true);
		unmount();
		expect(hasPendingSave()).toBe(false);
	});

	test('cancel and back return to the returnTo path without saving', async () => {
		await mount({ returnTo: '/vehicles/v1' });
		await fireEvent.click(screen.getByRole('button', { name: /Cancel/ }));
		await fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
		expect(gotoDynamic).toHaveBeenCalledTimes(2);
		expect(gotoDynamic).toHaveBeenCalledWith('/vehicles/v1');
		expect(addTerm).not.toHaveBeenCalled();
	});

	test('a policy that no longer exists is reported and the user is sent back', async () => {
		getPolicy.mockRejectedValue(new ApiError('Policy not found', 404));
		await mount({ returnTo: '/insurance' });
		expect(showError).toHaveBeenCalledWith('That policy no longer exists.');
		expect(gotoDynamic).toHaveBeenCalledWith('/insurance');
	});

	test('a server failure stays on the page with a Retry that reloads the policy', async () => {
		getPolicy.mockRejectedValueOnce(new ApiError('Internal server error', 500));
		await mount({ returnTo: '/insurance' });
		expect(screen.getByText("Couldn't load this policy")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(gotoDynamic).not.toHaveBeenCalled();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(getPolicy).toHaveBeenCalledTimes(2);
		expect(screen.queryByText("Couldn't load this policy")).toBeNull();
	});

	test('keeps the header and shows field skeletons while the policy loads', async () => {
		getPolicy.mockReturnValue(new Promise(() => {}));
		await mount();
		expect(screen.getByRole('status', { name: 'Loading policy' })).toBeInTheDocument();
		expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
		expect(screen.queryByLabelText(/Start date/)).toBeNull();
	});
});

describe('InsuranceTermForm edit mode', () => {
	test('prefills every field and the covered vehicles from the term', async () => {
		await mount({ termId: 't1' });
		expect(screen.getByRole('heading', { name: 'Edit term' })).toBeInTheDocument();
		expect(field('start-date')).toHaveValue('2025-06-01');
		expect(field('end-date')).toHaveValue('2026-06-01');
		expect(field('policy-number')).toHaveValue('POL-1');
		expect(field('coverage-desc')).toHaveValue('Comprehensive');
		expect(field('deductible')).toHaveValue(500);
		expect(field('coverage-limit')).toHaveValue(50000);
		expect(field('agent-name')).toHaveValue('Sam');
		expect(field('agent-phone')).toHaveValue('555-0101');
		expect(field('agent-email')).toHaveValue('sam@example.com');
		expect(field('total-cost')).toHaveValue(1200);
		expect(field('monthly-cost')).toHaveValue(100);
		expect(field('payment-amount')).toHaveValue(1200);
		expect(document.getElementById('premium-frequency')).toHaveTextContent('Annual');
		expect(screen.getByRole('checkbox', { name: '2019 Honda Civic' })).toHaveAttribute(
			'aria-checked',
			'true'
		);
		expect(screen.getByRole('checkbox', { name: 'Daily' })).toHaveAttribute(
			'aria-checked',
			'false'
		);
		expect(screen.getByRole('button', { name: /Update term/ })).toBeInTheDocument();
	});

	test('loads the saved Fixed $ split, leaves it out of an untouched save and sends it once changed', async () => {
		getPolicy.mockResolvedValue(
			makePolicy({
				terms: [
					{
						...FULL_TERM,
						premiumSplit: {
							method: 'absolute',
							allocations: [
								{ vehicleId: 'v1', amount: 900 },
								{ vehicleId: 'v2', amount: 300 }
							]
						}
					}
				],
				termVehicleCoverage: [
					{ termId: 't1', vehicleId: 'v1' },
					{ termId: 't1', vehicleId: 'v2' }
				]
			})
		);
		await mount({ termId: 't1' });

		expect(screen.getByRole('spinbutton', { name: 'Amount for Daily' })).toHaveValue(900);
		expect(screen.getByRole('spinbutton', { name: 'Amount for 2019 Honda Civic' })).toHaveValue(
			300
		);
		await clickSave(/Update term/);
		expect(updateTerm.mock.calls[0]?.[2]).toStrictEqual({});

		await fireEvent.input(screen.getByRole('spinbutton', { name: 'Amount for Daily' }), {
			target: { value: '800' }
		});
		await fireEvent.input(screen.getByRole('spinbutton', { name: 'Amount for 2019 Honda Civic' }), {
			target: { value: '400' }
		});
		await clickSave(/Update term/);
		expect(updateTerm.mock.calls[1]?.[2]).toStrictEqual({
			splitConfig: {
				method: 'absolute',
				allocations: [
					{ vehicleId: 'v1', amount: 800 },
					{ vehicleId: 'v2', amount: 400 }
				]
			}
		});
	});

	describe('a legacy monthly-only term with a Fixed $ split', () => {
		const LEGACY_START = new Date(2026, 2, 15, 9, 0).toISOString();
		const LEGACY_END = new Date(2026, 3, 15, 9, 0).toISOString();
		const ALLOCATIONS = [
			{ vehicleId: 'v1', amount: 120 },
			{ vehicleId: 'v2', amount: 80 }
		];

		beforeEach(() => {
			getPolicy.mockResolvedValue(
				makePolicy({
					terms: [
						makeTerm({
							id: 't1',
							startDate: LEGACY_START,
							endDate: LEGACY_END,
							policyNumber: 'OLD-1',
							totalCost: null,
							monthlyCost: 100,
							premiumSplit: { method: 'absolute', allocations: ALLOCATIONS },
							premiumShares: ALLOCATIONS
						})
					],
					termVehicleCoverage: [
						{ termId: 't1', vehicleId: 'v1' },
						{ termId: 't1', vehicleId: 'v2' }
					]
				})
			);
		});

		test('editing only the policy number keeps the stored premium and saves', async () => {
			await mount({ termId: 't1' });
			await splitFieldLoaded();
			expect(screen.getByText('$200.00 / $200.00')).toBeInTheDocument();
			expect(screen.getByText('Premium (saved)')).toBeInTheDocument();
			expect(screen.queryByText('Total')).toBeNull();
			expect(
				screen.queryByText("Saving replaces this term's premium expenses with the new split.", {
					exact: false
				})
			).toBeNull();
			expect(keptPremiumNote()).toHaveTextContent(
				'This term keeps its saved premium of $200.00. Change the dates or costs to recalculate it.'
			);
			expect(screen.queryByText(MONTHLY_PREMIUM_COPY)).toBeNull();

			await type('policy-number', 'NEW-2');
			await clickSave(/Update term/);

			expect(screen.queryByText('Split amounts must total the premium')).toBeNull();
			expect(updateTerm).toHaveBeenCalledTimes(1);
			expect(updateTerm).toHaveBeenCalledWith('p1', 't1', { policyNumber: 'NEW-2' });
			expect(showSuccess).toHaveBeenCalledWith('Term updated successfully');
		});

		test('changing the monthly cost prices the premium again and asks for a matching split', async () => {
			await mount({ termId: 't1' });
			await type('monthly-cost', '150');
			await splitFieldLoaded();
			expect(screen.getByText('$200.00 / $150.00')).toBeInTheDocument();
			expect(keptPremiumNote()).toBeNull();
			expect(screen.queryByText('Premium (saved)')).toBeNull();
			expect(screen.getByText('Total')).toBeInTheDocument();
			expect(screen.getByText(MONTHLY_PREMIUM_COPY)).toBeInTheDocument();

			await clickSave(/Update term/);
			expect(screen.getByText('Split amounts must total the premium')).toBeInTheDocument();
			expect(updateTerm).not.toHaveBeenCalled();
		});

		test('moving the end date sends the typed day and prices the new months', async () => {
			await mount({ termId: 't1' });
			await type('end-date', '2026-05-15');
			await splitFieldLoaded();
			expect(screen.getByText('$200.00 / $200.00')).toBeInTheDocument();

			await clickSave(/Update term/);
			expect(updateTerm.mock.calls[0]?.[2]).toStrictEqual({
				endDate: dateOnlyToISO('2026-05-15'),
				splitConfig: { method: 'absolute', allocations: ALLOCATIONS }
			});
		});

		test('dropping a covered car sends the new coverage', async () => {
			await mount({ termId: 't1' });
			await fireEvent.click(screen.getByRole('checkbox', { name: '2019 Honda Civic' }));
			await clickSave(/Update term/);
			expect(updateTerm.mock.calls[0]?.[2].vehicleCoverage).toStrictEqual({ vehicleIds: ['v1'] });
		});
	});

	test('a 24-month monthly-only Kiritimati term with a fixed split sends only the policy number', async () => {
		const savedShares = [
			{ vehicleId: 'v1', amount: 1200 },
			{ vehicleId: 'v2', amount: 1200 }
		];
		getPolicy.mockResolvedValue(
			makePolicy({
				terms: [
					makeTerm({
						id: 't1',
						startDate: '2026-02-28T22:00:00.000Z',
						endDate: '2028-02-29T22:00:00.000Z',
						policyNumber: 'KIR-1',
						totalCost: null,
						monthlyCost: 100,
						premiumSplit: { method: 'absolute', allocations: savedShares },
						premiumShares: savedShares
					})
				],
				termVehicleCoverage: [
					{ termId: 't1', vehicleId: 'v1' },
					{ termId: 't1', vehicleId: 'v2' }
				]
			})
		);
		await mount({ termId: 't1' });
		await splitFieldLoaded();
		expect(screen.getByText('$2,400.00 / $2,400.00')).toBeInTheDocument();
		expect(screen.getByText('Premium (saved)')).toBeInTheDocument();

		await type('policy-number', 'KIR-2');
		await clickSave(/Update term/);

		expect(screen.queryByText('Split amounts must total the premium')).toBeNull();
		expect(updateTerm).toHaveBeenCalledWith('p1', 't1', { policyNumber: 'KIR-2' });
	});

	describe('an unchanged edit shows each car the share its term stores', () => {
		const storedTerm = (premiumSplit: InsuranceTerm['premiumSplit'], shares: StoredShares) =>
			makePolicy({
				terms: [
					makeTerm({
						id: 't1',
						startDate: dateOnlyToISO('2026-03-15'),
						endDate: dateOnlyToISO('2026-05-15'),
						totalCost: null,
						monthlyCost: 100,
						premiumSplit,
						premiumShares: shares
					})
				],
				termVehicleCoverage: [
					{ termId: 't1', vehicleId: 'v1' },
					{ termId: 't1', vehicleId: 'v2' }
				]
			});

		test('Even shows the stored shares until the split changes', async () => {
			getPolicy.mockResolvedValue(
				storedTerm({ method: 'even', vehicleIds: ['v1', 'v2'] }, [
					{ vehicleId: 'v1', amount: 99.99 },
					{ vehicleId: 'v2', amount: 100.01 }
				])
			);
			await mount({ termId: 't1' });
			await splitFieldLoaded();
			expect(splitRowText('Daily')).toBe('Daily $99.99');
			expect(splitRowText('2019 Honda Civic')).toBe('2019 Honda Civic $100.01');
			expect(screen.getByText('Premium (saved)')).toBeInTheDocument();

			await fireEvent.click(screen.getByRole('button', { name: 'Fixed $' }));
			await fireEvent.click(screen.getByRole('button', { name: 'Even' }));
			expect(splitRowText('Daily')).toBe('Daily $100.00');
			expect(splitRowText('2019 Honda Civic')).toBe('2019 Honda Civic $100.00');
		});

		test('Fixed $ fills each amount with the stored share', async () => {
			getPolicy.mockResolvedValue(
				storedTerm(
					{
						method: 'absolute',
						allocations: [
							{ vehicleId: 'v1', amount: 120 },
							{ vehicleId: 'v2', amount: 80 }
						]
					},
					[
						{ vehicleId: 'v1', amount: 130 },
						{ vehicleId: 'v2', amount: 70 }
					]
				)
			);
			await mount({ termId: 't1' });
			await splitFieldLoaded();
			expect(screen.getByRole('spinbutton', { name: 'Amount for Daily' })).toHaveValue(130);
			expect(screen.getByRole('spinbutton', { name: 'Amount for 2019 Honda Civic' })).toHaveValue(
				70
			);
			expect(screen.getByText('$200.00 / $200.00')).toBeInTheDocument();

			await type('agent-name', 'Kim');
			await clickSave(/Update term/);
			expect(updateTerm).toHaveBeenCalledWith('p1', 't1', { agentName: 'Kim' });
		});
	});

	test('an unknown term id reports and navigates back', async () => {
		await mount({ termId: 'missing', returnTo: '/insurance/p1' });
		expect(showError).toHaveBeenCalledWith('That term no longer exists.');
		expect(gotoDynamic).toHaveBeenCalledWith('/insurance/p1');
	});

	test('sends null for fields the user cleared so the server drops them', async () => {
		getPolicy.mockResolvedValue(
			makePolicy({
				terms: [
					makeTerm({
						id: 't1',
						startDate: dateOnlyToISO('2025-06-01'),
						endDate: dateOnlyToISO('2026-06-01'),
						policyNumber: 'POL-1'
					})
				],
				termVehicleCoverage: [{ termId: 't1', vehicleId: 'v1' }]
			})
		);
		await mount({ termId: 't1' });
		await type('policy-number', '');
		await clickSave(/Update term/);
		expect(updateTerm).toHaveBeenCalledWith('p1', 't1', { policyNumber: null });
		expect(showSuccess).toHaveBeenCalledWith('Term updated successfully');
		expect(gotoDynamic).toHaveBeenCalledWith('/insurance');
	});

	test('sends only the edited value, not the prefilled ones, on update', async () => {
		await mount({ termId: 't1' });
		await type('agent-name', 'Alex');
		await clickSave(/Update term/);
		expect(updateTerm).toHaveBeenCalledWith('p1', 't1', { agentName: 'Alex' });
	});

	test('a changed cost is sent with the split it prices', async () => {
		await mount({ termId: 't1' });
		await type('total-cost', '1300');
		await clickSave(/Update term/);
		expect(updateTerm).toHaveBeenCalledWith('p1', 't1', {
			totalCost: 1300,
			splitConfig: { method: 'even', vehicleIds: ['v2'] }
		});
	});

	test('adding a car on update sends the new coverage', async () => {
		await mount({ termId: 't1' });
		await fireEvent.click(screen.getByRole('checkbox', { name: 'Daily' }));
		await clickSave(/Update term/);
		expect(updateTerm.mock.calls[0]?.[2].vehicleCoverage).toStrictEqual({
			vehicleIds: ['v2', 'v1']
		});
	});

	test('a set premium frequency can be cleared back to Not specified', async () => {
		await mount({ termId: 't1' });
		await fireEvent.click(document.getElementById('premium-frequency') as HTMLElement);
		await settle();
		await fireEvent.pointerUp(screen.getByRole('option', { name: 'Not specified' }));
		await settle();
		await clickSave(/Update term/);
		expect(updateTerm.mock.calls[0]?.[2]?.premiumFrequency).toBeNull();
	});

	test('an update failure reports with the update verb', async () => {
		updateTerm.mockRejectedValue(new ApiError('Internal server error', 500));
		await mount({ termId: 't1' });
		await clickSave(/Update term/);
		expect(showError).toHaveBeenCalledWith(`Couldn't update the term. ${SERVER_FAILURE_MESSAGE}`);
	});

	test('taking off a car that still has coverage on the term reports the conflict and stays', async () => {
		updateTerm.mockRejectedValue(
			new ApiError(
				"This car has coverages saved on this term. Remove this car's coverages first",
				409
			)
		);
		await mount({ termId: 't1' });
		await fireEvent.click(screen.getByRole('checkbox', { name: 'Daily' }));
		await fireEvent.click(screen.getByRole('checkbox', { name: '2019 Honda Civic' }));
		await clickSave(/Update term/);
		expect(updateTerm.mock.calls[0]?.[2].vehicleCoverage).toStrictEqual({ vehicleIds: ['v1'] });
		expect(showError).toHaveBeenCalledWith(
			"Couldn't update the term. This car has coverages saved on this term. Remove this car's coverages first."
		);
		expect(gotoDynamic).not.toHaveBeenCalled();
	});
});

describe('InsuranceTermForm renew mode', () => {
	test('copies the previous term details but leaves the dates blank', async () => {
		await mount({ renewFrom: 't1' });
		expect(screen.getByRole('heading', { name: 'Renew term' })).toBeInTheDocument();
		expect(field('start-date')).toHaveValue('');
		expect(field('end-date')).toHaveValue('');
		expect(field('policy-number')).toHaveValue('POL-1');
		expect(field('agent-email')).toHaveValue('sam@example.com');
		expect(screen.getByRole('checkbox', { name: '2019 Honda Civic' })).toHaveAttribute(
			'aria-checked',
			'true'
		);
	});

	test('renewing posts a new term and confirms the renewal', async () => {
		await mount({ renewFrom: 't1' });
		await type('start-date', '2026-06-01');
		await type('end-date', '2027-06-01');
		await clickSave();
		const [policyId, body] = addTerm.mock.calls[0] ?? [];
		expect(policyId).toBe('p1');
		expect(body?.startDate).toBe(dateOnlyToISO('2026-06-01'));
		expect(body?.policyNumber).toBe('POL-1');
		expect(body?.premiumFrequency).toBe('Annual');
		expect(body?.vehicleCoverage.vehicleIds).toEqual(['v2']);
		expect(showSuccess).toHaveBeenCalledWith('Term renewed successfully');
	});

	test('renewing leaves out a covered car that is no longer in the garage', async () => {
		getPolicy.mockResolvedValue({
			...POLICY,
			termVehicleCoverage: [
				{ termId: 't1', vehicleId: 'v2' },
				{ termId: 't1', vehicleId: 'sold-car' }
			]
		});
		await mount({ renewFrom: 't1' });
		await type('start-date', '2026-06-01');
		await type('end-date', '2027-06-01');
		await clickSave();
		const [, body] = addTerm.mock.calls[0] ?? [];
		expect(body?.vehicleCoverage.vehicleIds).toEqual(['v2']);
	});

	const percentTerm = (vehicleIds: string[], percentages: number[]) => ({
		...POLICY,
		terms: [
			{
				...FULL_TERM,
				premiumSplit: {
					method: 'percentage' as const,
					allocations: vehicleIds.map((vehicleId, i) => ({
						vehicleId,
						percentage: percentages[i] ?? 0
					}))
				}
			}
		],
		termVehicleCoverage: vehicleIds.map(vehicleId => ({ termId: 't1', vehicleId }))
	});

	async function renewAndSave() {
		await mount({ renewFrom: 't1' });
		await type('start-date', '2026-06-01');
		await type('end-date', '2027-06-01');
		await clickSave();
		return addTerm.mock.calls[0]?.[1];
	}

	test('renewing keeps the % split when every covered car is still in the garage', async () => {
		getPolicy.mockResolvedValue(percentTerm(['v1', 'v2'], [70, 30]));
		const body = await renewAndSave();
		expect(body?.splitConfig).toStrictEqual({
			method: 'percentage',
			allocations: [
				{ vehicleId: 'v1', percentage: 70 },
				{ vehicleId: 'v2', percentage: 30 }
			]
		});
	});

	test('renewing without an archived car splits the rest evenly, not by the old %', async () => {
		getPolicy.mockResolvedValue(percentTerm(['v1', 'v2', 'sold-car'], [50, 30, 20]));
		const body = await renewAndSave();
		expect(body?.vehicleCoverage.vehicleIds).toEqual(['v1', 'v2']);
		expect(body?.splitConfig?.method).not.toBe('percentage');
	});

	test('an unknown renewFrom id falls back to an empty add form', async () => {
		await mount({ renewFrom: 'missing' });
		expect(screen.getByRole('heading', { name: 'Renew term' })).toBeInTheDocument();
		expect(field('policy-number')).toHaveValue('');
		expect(showError).not.toHaveBeenCalled();
	});
});

async function splitFieldLoaded() {
	await settle();
	await screen.findByRole('heading', { name: 'Premium per vehicle' });
}

describe('InsuranceTermForm premium review', () => {
	const TWO_CARS = [
		{ vehicleId: 'v1', amount: 350 },
		{ vehicleId: 'v2', amount: 350 }
	];
	const OFFER: TermPremiumCheck = { stored: 700, recalculated: 600, offer: true };
	const CASCADE_TWO =
		"Saving a new premium replaces this term's 2 premium expenses. Receipts and photos attached to them are permanently deleted, and their descriptions and tags go back to the defaults.";
	const CASCADE_ONE =
		"Saving a new premium replaces this term's premium expense. Receipts and photos attached to it are permanently deleted, and its description and tags go back to the defaults.";
	const acknowledgement = () =>
		screen.getByRole('checkbox', {
			name: 'Replace the premium expenses and delete their receipts'
		});

	function termWith(shares: StoredShares, overrides: Partial<InsuranceTerm> = {}) {
		return makeTerm({
			id: 't1',
			startDate: dateOnlyToISO('2025-10-01'),
			endDate: dateOnlyToISO('2026-04-01'),
			totalCost: null,
			monthlyCost: 100,
			premiumSplit: { method: 'even', vehicleIds: shares.map(share => share.vehicleId) },
			premiumShares: shares,
			...overrides
		});
	}

	function policyWith(term: InsuranceTerm) {
		getPolicy.mockResolvedValue(
			makePolicy({
				terms: [term],
				termVehicleCoverage: (term.premiumShares ?? []).map(share => ({
					termId: 't1',
					vehicleId: share.vehicleId
				}))
			})
		);
	}

	beforeEach(() => {
		policyWith(termWith(TWO_CARS));
		checkTermPremium.mockResolvedValue(OFFER);
	});

	test('rechecks the freshly loaded term and pre-fills the calculated premium', async () => {
		await mount({ termId: 't1', reviewPremium: true });
		expect(checkTermPremium).toHaveBeenCalledTimes(1);
		expect(checkTermPremium).toHaveBeenCalledWith('p1', termWith(TWO_CARS));
		expect(field('total-cost')).toHaveValue(600);
		expect(field('monthly-cost')).toHaveValue(100);
		expect(screen.getByTestId('premium-review').textContent?.replace(/\s+/g, ' ')).toContain(
			"Total cost is filled in with $600.00, the premium VROOM calculates from this term's dates and rate. The stored premium is $700.00."
		);
		expect(updateTerm).not.toHaveBeenCalled();
	});

	test('discloses the replaced expenses and their receipts and saves only once the owner confirms', async () => {
		await mount({ termId: 't1', reviewPremium: true });
		expect(screen.getByTestId('premium-replacement-cascade')).toHaveTextContent(CASCADE_TWO);
		await clickSave(/Update term/);
		expect(updateTerm).not.toHaveBeenCalled();
		expect(
			screen.getByText('Confirm that the premium expenses can be replaced, or cancel.')
		).toBeInTheDocument();
		await fireEvent.click(acknowledgement());
		await clickSave(/Update term/);
		expect(updateTerm).toHaveBeenCalledWith('p1', 't1', {
			totalCost: 600,
			splitConfig: { method: 'even', vehicleIds: ['v1', 'v2'] }
		});
	});

	test('a one-car term discloses its single replaced expense too', async () => {
		policyWith(termWith([{ vehicleId: 'v1', amount: 700 }]));
		await mount({ termId: 't1', reviewPremium: true });
		expect(screen.getByTestId('premium-replacement-cascade')).toHaveTextContent(CASCADE_ONE);
		await clickSave(/Update term/);
		expect(updateTerm).not.toHaveBeenCalled();
		await fireEvent.click(acknowledgement());
		await clickSave(/Update term/);
		expect(updateTerm).toHaveBeenCalledWith(
			'p1',
			't1',
			expect.objectContaining({ totalCost: 600 })
		);
	});

	test('a term the recheck no longer offers keeps its saved premium, as from a stale review link', async () => {
		policyWith(termWith(TWO_CARS, { totalCost: 660 }));
		checkTermPremium.mockResolvedValue({ stored: 660, recalculated: 660, offer: false });
		await mount({ termId: 't1', reviewPremium: true });
		expect(field('total-cost')).toHaveValue(660);
		expect(screen.getByTestId('premium-review-none')).toBeInTheDocument();
		expect(screen.queryByTestId('premium-replacement-cascade')).toBeNull();
		await clickSave(/Update term/);
		expect(updateTerm).toHaveBeenCalledWith('p1', 't1', {});
	});

	test('a failed recheck pre-fills nothing and can be retried', async () => {
		checkTermPremium.mockRejectedValueOnce(new ApiError('Service unavailable', 503));
		await mount({ termId: 't1', reviewPremium: true });
		expect(field('total-cost')).toHaveValue(null);
		const failure = screen.getByTestId('premium-review-error');
		expect(failure).toHaveTextContent("Couldn't check this term's premium");
		await fireEvent.click(within(failure).getByRole('button', { name: 'Retry' }));
		await settle();
		expect(screen.queryByTestId('premium-review-error')).toBeNull();
		expect(field('total-cost')).toHaveValue(600);
	});

	test('an ordinary edit does not check the premium', async () => {
		await mount({ termId: 't1' });
		expect(checkTermPremium).not.toHaveBeenCalled();
		expect(field('total-cost')).toHaveValue(null);
		expect(screen.queryByTestId('premium-review')).toBeNull();
	});
});
