import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { User } from '#lib/types/index.ts';
import type { AccountDeletionPreview, ScheduledAccountDeletion } from '#lib/services/auth-api.ts';
import { ApiError } from '#lib/utils/error-handling.ts';

const { authApi, vehicleApi, goto, toast, appStore } = vi.hoisted(() => ({
	authApi: {
		getDeletionPreview: vi.fn<() => Promise<AccountDeletionPreview>>(),
		scheduleDeletion: vi.fn<() => Promise<ScheduledAccountDeletion>>()
	},
	vehicleApi: { deleteVehicle: vi.fn<(id: string) => Promise<void>>() },
	goto: vi.fn<(href: string) => Promise<void>>(),
	toast: { success: vi.fn(), error: vi.fn() },
	appStore: {
		showError: vi.fn<(message: string) => void>(),
		showSuccess: vi.fn<(message: string) => void>(),
		removeVehicle: vi.fn<(id: string) => void>(),
		reset: vi.fn()
	}
}));

vi.mock('#lib/services/auth-api.ts', () => ({ authApi, ACCOUNT_DELETION_CONFIRMATION: 'DELETE' }));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi }));
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/paths', () => ({
	resolve: (path: string, params?: Record<string, string>) =>
		params ? path.replace('[id]', params['id'] ?? '') : path
}));
vi.mock('svelte-sonner', () => ({ toast }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore }));
vi.mock('#lib/utils/push.ts', () => ({
	releasePushForSignOut: () => Promise.resolve(null),
	deviceSubscriptionEndpoint: () => Promise.resolve(null)
}));

const fetchMock = vi.fn();
global.fetch = fetchMock;

const { authStore } = await import('#lib/stores/auth.svelte.ts');
const DeleteAccountFlow = (await import('../delete-account-flow.svelte')).default;

const USER: User = {
	id: 'leaver',
	email: 'leaver@example.com',
	displayName: 'Lee Ver',
	createdAt: '2024-01-01T12:00:00.000Z',
	updatedAt: '2024-01-01T12:00:00.000Z'
};

const ROADSTER = { id: 'car-roadster', name: '2021 Mazda Roadster', people: 2 };
const CAMRY = { id: 'car-camry', name: 'Family Camry', people: 1 };

function preview(overrides: Partial<AccountDeletionPreview> = {}): AccountDeletionPreview {
	return {
		graceDays: 7,
		sharedVehicles: [],
		sharedVehicleCount: 0,
		dueAt: null,
		removes: { vehicles: 3, expenses: 1204, photos: 56, trips: 78, insurancePolicies: 2 },
		...overrides
	};
}

const sharing = (...cars: (typeof ROADSTER)[]) =>
	preview({ sharedVehicles: cars, sharedVehicleCount: cars.length });

const QUEUED_EXPENSE = {
	id: 'queued-1',
	clientId: 'c-queued-1',
	vehicleId: 'car-own',
	tags: [],
	category: 'misc',
	amount: 5,
	date: '2024-01-01',
	timestamp: 1,
	synced: false,
	version: '3.0'
};

function signedOutResponse() {
	return {
		ok: false,
		status: 401,
		headers: new Headers({ 'content-type': 'application/json' }),
		json: () => Promise.resolve({ error: { message: 'Not signed in' } })
	};
}

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

async function mount() {
	const result = render(DeleteAccountFlow);
	await settle();
	return result;
}

async function continueTo(step: number) {
	await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
	await waitFor(() => expect(screen.getByText(`Step ${step} of 3`)).toBeInTheDocument());
}

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	authStore.setUser({ ...USER });
	authApi.getDeletionPreview.mockResolvedValue(preview());
	authApi.scheduleDeletion.mockResolvedValue({ requestedAt: 1_767_225_600, dueAt: 1_767_830_400 });
	vehicleApi.deleteVehicle.mockResolvedValue();
	goto.mockResolvedValue();
	fetchMock.mockResolvedValue(signedOutResponse());
});

afterEach(() => {
	cleanup();
	authStore.clearUser();
});

describe('step 1: export first, then counts only', () => {
	test('offers the export before the counts, linking to the one in Settings › Your data', async () => {
		await mount();
		const exportCard = screen.getByTestId('delete-account-export');
		const counts = screen.getByTestId('delete-account-counts');
		expect(
			exportCard.compareDocumentPosition(counts) & Node.DOCUMENT_POSITION_FOLLOWING
		).toBeTruthy();
		expect(within(exportCard).getByRole('link', { name: 'Export everything' })).toHaveAttribute(
			'href',
			'/settings/data#export'
		);
	});

	test('shows the five counts and nothing else about the data', async () => {
		authApi.getDeletionPreview.mockResolvedValue(sharing(ROADSTER));
		await mount();
		const counts = screen.getByTestId('delete-account-counts');
		const rows = within(counts)
			.getAllByRole('term')
			.map(term => [term.textContent?.trim(), term.nextElementSibling?.textContent?.trim()]);
		expect(rows).toEqual([
			['Vehicles', '3'],
			['Expenses', '1,204'],
			['Photos', '56'],
			['Trips', '78'],
			['Insurance policies', '2']
		]);
		expect(screen.queryByText(ROADSTER.name)).toBeNull();
	});

	test('a failed load shows a retry in place of the counts, and Continue waits for it', async () => {
		authApi.getDeletionPreview.mockRejectedValueOnce(new Error('offline'));
		await mount();
		expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load what gets deleted");
		expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();

		await fireEvent.click(screen.getByRole('button', { name: /Try again|Retry/ }));
		await settle();
		expect(screen.getByTestId('delete-account-counts')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
	});
});

describe('step 2: each shared car is handed over or deleted', () => {
	test('lists each shared car with a hand-over through its People tab and a delete', async () => {
		authApi.getDeletionPreview.mockResolvedValue(sharing(ROADSTER, CAMRY));
		await mount();
		await continueTo(2);

		const cars = screen.getAllByTestId('delete-account-shared-car');
		expect(cars).toHaveLength(2);
		expect(within(cars[0]!).getByText('Shared with 2 people')).toBeInTheDocument();
		expect(within(cars[1]!).getByText('Shared with 1 person')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: `Hand over ${ROADSTER.name}` })).toHaveAttribute(
			'href',
			`/vehicles/${ROADSTER.id}?tab=people`
		);
		expect(screen.getByRole('button', { name: `Delete ${CAMRY.name}` })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
	});

	test('Check again picks up a hand-over the sharee accepted, and then Continue opens', async () => {
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(ROADSTER));
		await mount();
		await continueTo(2);
		expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();

		authApi.getDeletionPreview.mockResolvedValueOnce(preview());
		await fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
		await settle();

		expect(screen.getByTestId('delete-account-no-shared')).toHaveTextContent(
			'None of your cars are shared.'
		);
		expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
	});

	test('with no shared cars it says so and lets you continue', async () => {
		await mount();
		await continueTo(2);
		expect(screen.getByText('None of your cars are shared.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
	});

	test('the delete confirmation says what goes now and that cancelling the account deletion will not restore it', async () => {
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(ROADSTER));
		await mount();
		await continueTo(2);

		await fireEvent.click(screen.getByRole('button', { name: `Delete ${ROADSTER.name}` }));
		const dialog = await screen.findByRole('alertdialog');
		expect(within(dialog).getByText(`Delete ${ROADSTER.name}?`)).toBeInTheDocument();
		expect(dialog).toHaveTextContent(
			`${ROADSTER.name} and everything attached to it (expenses, fuel and charging history, odometer readings, financing details and uploaded photos) are deleted now, and it's gone for the 2 people it's shared with. Cancelling your account deletion won't restore it.`
		);

		authApi.getDeletionPreview.mockResolvedValueOnce(preview());
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete car' }));
		await settle();

		expect(vehicleApi.deleteVehicle).toHaveBeenCalledWith(ROADSTER.id);
		expect(appStore.removeVehicle).toHaveBeenCalledWith(ROADSTER.id);
		expect(screen.getByText('None of your cars are shared.')).toBeInTheDocument();
	});

	test('a failed car delete keeps the confirmation open and the car listed', async () => {
		authApi.getDeletionPreview.mockResolvedValue(sharing(ROADSTER));
		vehicleApi.deleteVehicle.mockRejectedValueOnce(new Error('offline'));
		await mount();
		await continueTo(2);

		await fireEvent.click(screen.getByRole('button', { name: `Delete ${ROADSTER.name}` }));
		const dialog = await screen.findByRole('alertdialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete car' }));
		await settle();

		expect(appStore.showError).toHaveBeenCalledWith(
			expect.stringContaining(`Couldn't delete ${ROADSTER.name}.`)
		);
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
		expect(appStore.removeVehicle).not.toHaveBeenCalled();
	});
});

describe('step 3: typing DELETE schedules the deletion', () => {
	async function atStepThree() {
		await mount();
		await continueTo(2);
		await continueTo(3);
	}

	test('the button stays disabled until DELETE is typed exactly', async () => {
		await atStepThree();
		const input = screen.getByLabelText('Type DELETE to confirm');
		const button = screen.getByRole('button', { name: 'Delete my account' });
		expect(button).toBeDisabled();

		await fireEvent.input(input, { target: { value: 'delete' } });
		expect(button).toBeDisabled();
		await fireEvent.input(input, { target: { value: 'DELETE ' } });
		expect(button).toBeDisabled();
		await fireEvent.input(input, { target: { value: 'DELETE' } });
		expect(button).toBeEnabled();

		await fireEvent.click(button);
		await settle();
		expect(authApi.scheduleDeletion).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(goto).toHaveBeenCalledWith('/auth'));
	});

	test("the forced sign-out after scheduling keeps this device's unsynced writes", async () => {
		localStorage.setItem(`vroom_offline_vehicles:${USER.id}`, '[]');
		localStorage.setItem(`vroom_offline_expenses:${USER.id}`, JSON.stringify([QUEUED_EXPENSE]));
		await atStepThree();

		await fireEvent.input(screen.getByLabelText('Type DELETE to confirm'), {
			target: { value: 'DELETE' }
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
		await waitFor(() => expect(goto).toHaveBeenCalledWith('/auth'));

		expect(authStore.isAuthenticated).toBe(false);
		expect(localStorage.getItem(`vroom_offline_vehicles:${USER.id}`)).toBeNull();
		expect(JSON.parse(localStorage.getItem(`vroom_offline_expenses:${USER.id}`) ?? '[]')).toEqual([
			QUEUED_EXPENSE
		]);
		expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('Sign in before then'));
	});

	test('a car shared since step 2 sends you back there, still signed in', async () => {
		await atStepThree();
		authApi.scheduleDeletion.mockRejectedValueOnce(
			new ApiError('Hand each shared car over', 409, undefined, 'SHARED_VEHICLES')
		);
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(CAMRY));

		await fireEvent.input(screen.getByLabelText('Type DELETE to confirm'), {
			target: { value: 'DELETE' }
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
		await settle();

		expect(screen.getByText('Step 2 of 3')).toBeInTheDocument();
		expect(screen.getByTestId('delete-account-still-shared')).toBeInTheDocument();
		expect(screen.getByText(CAMRY.name)).toBeInTheDocument();
		expect(authStore.isAuthenticated).toBe(true);
	});

	test('any other refusal shows inline and keeps you signed in', async () => {
		await atStepThree();
		authApi.scheduleDeletion.mockRejectedValueOnce(
			new ApiError(
				'Make someone else a full admin before this account is deleted',
				409,
				undefined,
				'LAST_ADMIN'
			)
		);

		await fireEvent.input(screen.getByLabelText('Type DELETE to confirm'), {
			target: { value: 'DELETE' }
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
		await settle();

		expect(screen.getByText('Step 3 of 3')).toBeInTheDocument();
		expect(screen.getByRole('alert')).toHaveTextContent('Make someone else a full admin');
		expect(authStore.isAuthenticated).toBe(true);
		expect(goto).not.toHaveBeenCalled();
	});
});
