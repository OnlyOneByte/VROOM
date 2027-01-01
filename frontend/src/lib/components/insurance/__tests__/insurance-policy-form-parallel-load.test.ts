import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { InsurancePolicy, Vehicle } from '#lib/types/index.ts';
import { VEHICLES, makePolicy, settle } from './insurance-fixtures.ts';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { BACK_DRAFTS_KEY } from '#lib/utils/offline-owner.ts';

type Snapshot = { id: string; capture: () => string | null };

const nav = vi.hoisted(() => ({ snapshots: [] as Snapshot[] }));

vi.mock('$app/navigation', () => ({
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	snapshot: (options: Snapshot) => nav.snapshots.push(options)
}));
vi.mock('$app/paths', async () => ({
	resolve: (await import('./insurance-fixtures.ts')).resolveRoute
}));

const gotoDynamic = vi.fn<(url: string) => void>();
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic: (url: string) => gotoDynamic(url) }));

const showError = vi.fn<(message: string) => void>();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: {
		showError: (message: string) => showError(message),
		showSuccess: vi.fn(),
		reset: vi.fn()
	}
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

type EditDraft = {
	version: string;
	value: { company: string; selectedVehicleIds: string[]; notes: string; isActive: boolean };
};

function leaveWithEditDraft(): EditDraft {
	const editSnapshot = nav.snapshots.find(s => s.id === 'policy-edit-form');
	const key = editSnapshot?.capture();
	if (!key) throw new Error('The edit form kept no draft');
	const drafts = JSON.parse(sessionStorage.getItem(BACK_DRAFTS_KEY) || '{}');
	const [, json] = drafts[key] as [string, string];
	return JSON.parse(json) as EditDraft;
}

async function editCompany(value: string) {
	await fireEvent.input(document.getElementById('company')!, { target: { value } });
	await settle();
}

const existing = makePolicy({
	id: 'p1',
	company: 'Acme Mutual',
	notes: 'Old note',
	isActive: false,
	vehicleIds: ['v2'],
	updatedAt: '2025-03-01T00:00:00.000Z'
});

const other = makePolicy({
	id: 'p2',
	company: 'Beacon Insurance',
	notes: 'Second policy',
	isActive: true,
	vehicleIds: ['v1'],
	updatedAt: '2025-04-01T00:00:00.000Z'
});

beforeEach(() => {
	vi.clearAllMocks();
	nav.snapshots.length = 0;
	sessionStorage.clear();
	authStore.setUser({
		id: 'ana',
		email: 'ana@example.com',
		displayName: 'Ana',
		createdAt: '2026-01-01T00:00:00Z',
		updatedAt: '2026-01-01T00:00:00Z'
	});
	getPolicy.mockResolvedValue(existing);
});

afterEach(() => {
	cleanup();
	authStore.clearUser();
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

		await editCompany('Acme Mutual Group');
		const draft = leaveWithEditDraft();
		expect(draft.version).toBe('p1@2025-03-01T00:00:00.000Z');
		expect(draft.value).toEqual({
			company: 'Acme Mutual Group',
			selectedVehicleIds: ['v2'],
			notes: 'Old note',
			isActive: false
		});
	});

	test('a vehicle failure shows the error and Retry while the policy is still pending', async () => {
		getVehicles.mockRejectedValue(new ApiError('SQLITE_BUSY', 500));
		getPolicy.mockReturnValue(new Promise(() => {}));
		render(InsurancePolicyForm, { props: { policyId: 'p1' } });
		await settle();

		expect(screen.queryByRole('status', { name: 'Loading policy' })).toBeNull();
		expect(screen.getByText("Couldn't load this policy")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument();
	});

	test('a vehicle failure still wins over a policy that was missing first, as before', async () => {
		const vehicles = deferred<Vehicle[]>();
		getVehicles.mockReturnValue(vehicles.promise);
		getPolicy.mockRejectedValue(new ApiError('Policy not found', 404));
		render(InsurancePolicyForm, { props: { policyId: 'p1' } });
		await settle();
		expect(showError).not.toHaveBeenCalled();
		expect(gotoDynamic).not.toHaveBeenCalled();

		vehicles.reject(new ApiError('SQLITE_BUSY', 500));
		await settle();

		expect(screen.getByText("Couldn't load this policy")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(showError).not.toHaveBeenCalled();
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test('a missing policy still redirects once the vehicles load', async () => {
		getVehicles.mockResolvedValue(VEHICLES);
		getPolicy.mockRejectedValue(new ApiError('Policy not found', 404));
		render(InsurancePolicyForm, { props: { policyId: 'p1', returnTo: '/insurance' } });
		await settle();

		expect(showError).toHaveBeenCalledWith('That policy no longer exists.');
		expect(gotoDynamic).toHaveBeenCalledWith('/insurance');
	});

	test('a policy that fails to load shows the error card once the vehicles load', async () => {
		getVehicles.mockResolvedValue(VEHICLES);
		getPolicy.mockRejectedValue(new ApiError('SQLITE_BUSY', 500));
		render(InsurancePolicyForm, { props: { policyId: 'p1' } });
		await settle();

		expect(screen.getByText("Couldn't load this policy")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(gotoDynamic).not.toHaveBeenCalled();
	});
});

describe('InsurancePolicyForm edit mode keeps to the policy in the URL', () => {
	test('a policy ID that changes mid-load fills the form with the current policy', async () => {
		const vehicles = deferred<Vehicle[]>();
		getVehicles.mockReturnValueOnce(vehicles.promise).mockResolvedValue(VEHICLES);
		getPolicy.mockImplementation(id => Promise.resolve(id === 'p2' ? other : existing));
		const { rerender } = render(InsurancePolicyForm, { props: { policyId: 'p1' } });
		await settle();

		await rerender({ policyId: 'p2' });
		vehicles.resolve(VEHICLES);
		await settle();

		expect(getPolicy).toHaveBeenLastCalledWith('p2');
		expect(document.getElementById('company')).toHaveValue('Beacon Insurance');
		expect(document.getElementById('notes')).toHaveValue('Second policy');

		await editCompany('Beacon Insurance Co');
		const draft = leaveWithEditDraft();
		expect(draft.version).toBe('p2@2025-04-01T00:00:00.000Z');
		expect(draft.value.selectedVehicleIds).toEqual(['v1']);
	});

	test("a stale policy's 404 neither reports nor redirects", async () => {
		const vehicles = deferred<Vehicle[]>();
		getVehicles.mockReturnValueOnce(vehicles.promise).mockResolvedValue(VEHICLES);
		getPolicy.mockImplementation(id =>
			id === 'p2' ? Promise.resolve(other) : Promise.reject(new ApiError('Policy not found', 404))
		);
		const { rerender } = render(InsurancePolicyForm, { props: { policyId: 'p1' } });
		await settle();

		await rerender({ policyId: 'p2' });
		vehicles.resolve(VEHICLES);
		await settle();

		expect(showError).not.toHaveBeenCalled();
		expect(gotoDynamic).not.toHaveBeenCalled();
		expect(document.getElementById('company')).toHaveValue('Beacon Insurance');
	});
});
