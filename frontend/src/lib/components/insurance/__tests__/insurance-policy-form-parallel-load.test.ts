import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { InsurancePolicy, Vehicle } from '#lib/types/index.ts';
import { VEHICLES, makePolicy, settle } from './insurance-fixtures.ts';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';

vi.mock('$app/navigation', () => ({
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	snapshot: vi.fn()
}));
vi.mock('$app/paths', async () => ({
	resolve: (await import('./insurance-fixtures.ts')).resolveRoute
}));

const gotoDynamic = vi.fn<(url: string) => void>();
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic: (url: string) => gotoDynamic(url) }));

const showError = vi.fn<(message: string) => void>();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: (message: string) => showError(message), showSuccess: vi.fn() }
}));

const getVehicles = vi.fn<() => Promise<Vehicle[]>>();
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => getVehicles() }
}));

const getPolicy = vi.fn<(id: string) => Promise<InsurancePolicy>>();
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: { getPolicy: (id: string) => getPolicy(id) }
}));

vi.mock('#lib/components/common/date-picker.svelte', async () => ({
	default: (await import('./DatePickerStub.svelte')).default
}));

const InsurancePolicyForm = (await import('../form/InsurancePolicyForm.svelte')).default;

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const existing = makePolicy({
	id: 'p1',
	company: 'Acme Mutual',
	notes: 'Old note',
	isActive: false,
	vehicleIds: ['v2']
});

beforeEach(() => {
	vi.clearAllMocks();
	getPolicy.mockResolvedValue(existing);
});

afterEach(() => {
	cleanup();
});

describe('InsurancePolicyForm edit mode loads the policy and vehicles together', () => {
	test('asks for the policy while GET /vehicles is still pending', async () => {
		getVehicles.mockReturnValue(new Promise(() => {}));
		render(InsurancePolicyForm, { props: { policyId: 'p1' } });
		await settle();

		expect(getVehicles).toHaveBeenCalledTimes(1);
		expect(getPolicy).toHaveBeenCalledWith('p1');
		expect(screen.getByRole('status', { name: 'Loading policy' })).toBeInTheDocument();
	});

	test('a policy that arrives before the vehicles fills the form once the vehicles land', async () => {
		const vehicles = deferred<Vehicle[]>();
		getVehicles.mockReturnValue(vehicles.promise);
		render(InsurancePolicyForm, { props: { policyId: 'p1' } });
		await settle();
		expect(screen.queryByLabelText(/Insurance company/)).toBeNull();

		vehicles.resolve(VEHICLES);
		await settle();

		expect(document.getElementById('company')).toHaveValue('Acme Mutual');
		expect(document.getElementById('notes')).toHaveValue('Old note');
		expect(screen.getByRole('checkbox', { name: 'Active policy' })).toHaveAttribute(
			'aria-checked',
			'false'
		);
		expect(screen.getByRole('button', { name: /Update policy/ })).toBeInTheDocument();
	});

	test('a vehicle failure still wins over a missing policy, as before', async () => {
		getVehicles.mockRejectedValue(new ApiError('SQLITE_BUSY', 500));
		getPolicy.mockRejectedValue(new ApiError('Policy not found', 404));
		render(InsurancePolicyForm, { props: { policyId: 'p1' } });
		await settle();

		expect(screen.getByText("Couldn't load this policy")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(showError).not.toHaveBeenCalled();
		expect(gotoDynamic).not.toHaveBeenCalled();
	});
});
