import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { GrantedShare, TransferOverview, User, Vehicle } from '#lib/types/index.ts';
import type {
	AccountDeletionPreview,
	ScheduledAccountDeletion,
	SharedVehicleToResolve
} from '#lib/services/auth-api.ts';
import { tick } from 'svelte';
import { ApiError } from '#lib/utils/error-handling.ts';

const { authApi, vehicleApi, shareApi, transferApi, navigation, appStore, page } = vi.hoisted(
	() => ({
		authApi: {
			getDeletionPreview: vi.fn<() => Promise<AccountDeletionPreview>>(),
			scheduleDeletion: vi.fn<() => Promise<ScheduledAccountDeletion>>()
		},
		vehicleApi: {
			deleteVehicle: vi.fn<(id: string) => Promise<void>>(),
			getVehicles: vi.fn<(opts?: { includeArchived?: boolean }) => Promise<Vehicle[]>>()
		},
		shareApi: { listForVehicle: vi.fn<(vehicleId: string) => Promise<GrantedShare[]>>() },
		transferApi: { list: vi.fn<() => Promise<TransferOverview>>() },
		navigation: {
			goto: vi.fn<(href: string, opts?: object) => Promise<void>>(),
			preloadCode: vi.fn()
		},
		appStore: {
			showError: vi.fn<(message: string) => void>(),
			showSuccess: vi.fn<(message: string) => void>(),
			removeVehicle: vi.fn<(id: string) => void>(),
			reset: vi.fn()
		},
		page: { url: new URL('https://app.example/settings/account/delete') }
	})
);

vi.mock('#lib/services/auth-api.ts', () => ({ authApi, ACCOUNT_DELETION_CONFIRMATION: 'DELETE' }));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi }));
vi.mock('#lib/services/share-api.ts', () => ({ shareApi }));
vi.mock('#lib/services/transfer-api.ts', () => ({ transferApi }));
vi.mock('$app/navigation', () => navigation);
vi.mock('$app/state', () => ({ page }));
vi.mock('$app/paths', () => ({
	resolve: (path: string, params?: Record<string, string>) =>
		params ? path.replace('[id]', params['id'] ?? '') : path,
	match: vi.fn()
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore }));
vi.mock('#lib/utils/push.ts', () => ({
	releasePushForSignOut: () => Promise.resolve(null),
	deviceSubscriptionEndpoint: () => Promise.resolve(null)
}));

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
const ROADSTER_LABEL = `${ROADSTER.name} (RD-2021)`;
const CAMRY_LABEL = `${CAMRY.name} (2021 Toyota Camry · CAM-1)`;

function vehicle(id: string, extra: Partial<Vehicle> = {}): Vehicle {
	return {
		id,
		make: 'Mazda',
		model: 'Roadster',
		year: 2021,
		vehicleType: 'gas',
		trackFuel: true,
		trackCharging: false,
		createdAt: '2024-01-01T12:00:00.000Z',
		updatedAt: '2024-01-01T12:00:00.000Z',
		...extra
	};
}

function share(vehicleId: string, status: GrantedShare['status']): GrantedShare {
	return {
		id: `share-${vehicleId}-${status}`,
		vehicleId,
		ownerId: USER.id,
		sharedWithId: status === 'accepted' ? 'friend' : null,
		level: 'editor',
		status,
		createdAt: '2024-02-01T12:00:00.000Z',
		updatedAt: '2024-02-01T12:00:00.000Z',
		sharedWithEmail: 'friend@example.com',
		sharedWithName: status === 'accepted' ? 'Friend' : null
	};
}

const NO_TRANSFERS: TransferOverview = {
	offers: [],
	photoCopies: [],
	rules: { photosNotCopied: 'delete', copiedOriginals: 'keep', pendingInvites: 'cancel' }
};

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

const sharing = (...cars: SharedVehicleToResolve[]) =>
	preview({ sharedVehicles: cars, sharedVehicleCount: cars.length });

function deferred<T>() {
	let settle!: (value: T) => void;
	let fail!: (reason: unknown) => void;
	const promise = new Promise<T>((resolve, reject) => {
		settle = resolve;
		fail = reject;
	});
	return { promise, settle, fail };
}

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
	return new Response(JSON.stringify({ error: { message: 'Not signed in' } }), {
		status: 401,
		headers: { 'content-type': 'application/json' }
	});
}

const continueButton = () => screen.getByRole('button', { name: 'Continue' });

async function mount() {
	const result = render(DeleteAccountFlow);
	await waitFor(() => expect(authApi.getDeletionPreview).toHaveBeenCalled());
	return result;
}

async function mountLoaded() {
	const result = await mount();
	await waitFor(() => expect(continueButton()).toBeEnabled());
	return result;
}

async function continueTo(step: 2 | 3) {
	await fireEvent.click(continueButton());
	await waitFor(() => expect(screen.getByText(`Step ${step} of 3`)).toBeInTheDocument());
}

async function openedDialog() {
	const dialog = await screen.findByRole('alertdialog');
	await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
	return dialog;
}

async function atStepTwo() {
	await mountLoaded();
	await continueTo(2);
	await screen.findByTestId('delete-account-shared-cars');
}

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	page.url = new URL('https://app.example/settings/account/delete');
	authStore.setUser({ ...USER });
	authApi.getDeletionPreview.mockResolvedValue(preview());
	authApi.scheduleDeletion.mockResolvedValue({ requestedAt: 1_767_225_600, dueAt: 1_767_830_400 });
	vehicleApi.deleteVehicle.mockResolvedValue();
	vehicleApi.getVehicles.mockResolvedValue([
		vehicle(ROADSTER.id, { licensePlate: 'RD-2021' }),
		vehicle(CAMRY.id, { make: 'Toyota', model: 'Camry', licensePlate: 'CAM-1' })
	]);
	shareApi.listForVehicle.mockImplementation(async id => [share(id, 'accepted')]);
	transferApi.list.mockResolvedValue(NO_TRANSFERS);
	navigation.goto.mockResolvedValue();
	vi.mocked(fetch).mockImplementation(async () => signedOutResponse());
});

afterEach(() => {
	cleanup();
	authStore.clearUser();
});

describe('step 1: export first, then counts only', () => {
	test('offers the export before the counts, linking to the one in Settings › Your data', async () => {
		await mount();
		const counts = await screen.findByTestId('delete-account-counts');
		const exportCard = screen.getByTestId('delete-account-export');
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
		const counts = await screen.findByTestId('delete-account-counts');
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

	test('while the counts load it shows placeholders and Continue waits', async () => {
		const pending = deferred<AccountDeletionPreview>();
		authApi.getDeletionPreview.mockReturnValueOnce(pending.promise);
		await mount();
		expect(screen.getByTestId('delete-account-counts-loading')).toBeInTheDocument();
		expect(continueButton()).toBeDisabled();

		pending.settle(preview());
		expect(await screen.findByTestId('delete-account-counts')).toBeInTheDocument();
		expect(continueButton()).toBeEnabled();
	});

	test('a failed load shows a retry in place of the counts, and Continue waits for it', async () => {
		authApi.getDeletionPreview.mockRejectedValueOnce(new Error('offline'));
		await mount();
		expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load what gets deleted");
		expect(continueButton()).toBeDisabled();

		await fireEvent.click(screen.getByRole('button', { name: /Try again|Retry/ }));
		expect(await screen.findByTestId('delete-account-counts')).toBeInTheDocument();
		expect(continueButton()).toBeEnabled();
	});
});

describe('step 2: each shared car is handed over or deleted', () => {
	test('lists each shared car with what tells it apart, a hand-over through its People tab and a delete', async () => {
		authApi.getDeletionPreview.mockResolvedValue(sharing(ROADSTER, CAMRY));
		await atStepTwo();

		const cars = screen.getAllByTestId('delete-account-shared-car');
		expect(cars).toHaveLength(2);
		const roadster = cars.find(row => row.textContent?.includes(ROADSTER.name))!;
		const camry = cars.find(row => row.textContent?.includes(CAMRY.name))!;
		expect(roadster).toHaveTextContent('RD-2021 · Shared with 2 people');
		expect(camry).toHaveTextContent('2021 Toyota Camry · CAM-1 · Shared with 1 person');
		expect(
			within(roadster).getByRole('link', { name: `Hand over ${ROADSTER_LABEL}` })
		).toHaveAttribute('href', `/vehicles/${ROADSTER.id}?tab=people`);
		expect(
			within(camry).getByRole('button', { name: `Delete ${CAMRY_LABEL}` })
		).toBeInTheDocument();
		expect(vehicleApi.getVehicles).toHaveBeenCalledWith({ includeArchived: true });
		expect(shareApi.listForVehicle).toHaveBeenCalledWith(ROADSTER.id);
		expect(shareApi.listForVehicle).toHaveBeenCalledWith(CAMRY.id);
		expect(continueButton()).toBeDisabled();
	});

	test('two cars with the same name are told apart by plate or VIN, in the rows and the confirmations', async () => {
		const first = { id: 'civic-a', name: '2021 Honda Civic', people: 1 };
		const second = { id: 'civic-b', name: '2021 Honda Civic', people: 1 };
		authApi.getDeletionPreview.mockResolvedValue(sharing(first, second));
		vehicleApi.getVehicles.mockResolvedValue([
			vehicle(first.id, { make: 'Honda', model: 'Civic', licensePlate: 'AAA111' }),
			vehicle(second.id, { make: 'Honda', model: 'Civic', vin: '1HGCM82633A004352' })
		]);
		await atStepTwo();

		const deleteSecond = screen.getByRole('button', {
			name: 'Delete 2021 Honda Civic (VIN ending 4352)'
		});
		expect(
			screen.getByRole('button', { name: 'Delete 2021 Honda Civic (AAA111)' })
		).toBeInTheDocument();

		await fireEvent.click(deleteSecond);
		const dialog = await openedDialog();
		expect(
			within(dialog).getByText('Delete 2021 Honda Civic (VIN ending 4352)?')
		).toBeInTheDocument();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete car' }));
		await waitFor(() => expect(vehicleApi.deleteVehicle).toHaveBeenCalledWith(second.id));
		expect(vehicleApi.deleteVehicle).toHaveBeenCalledTimes(1);
	});

	test('two cars nothing tells apart are not deleted here: each links to its own page to delete it', async () => {
		const first = { id: 'civic-a', name: '2021 Honda Civic', people: 1 };
		const second = { id: 'civic-b', name: '2021 Honda Civic', people: 1 };
		authApi.getDeletionPreview.mockResolvedValue(sharing(first, second));
		vehicleApi.getVehicles.mockResolvedValue([
			vehicle(first.id, { make: 'Honda', model: 'Civic' }),
			vehicle(second.id, { make: 'Honda', model: 'Civic' })
		]);
		await atStepTwo();

		const rows = screen.getAllByTestId('delete-account-shared-car');
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toBe(rows[1]?.textContent);
		expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull();
		const opens = screen.getAllByRole('link', { name: 'Open 2021 Honda Civic to delete it' });
		expect(opens.map(link => link.textContent?.trim())).toEqual([
			'Open the car to delete it',
			'Open the car to delete it'
		]);
		expect(opens.map(link => link.getAttribute('href')).sort()).toEqual([
			`/vehicles/${first.id}`,
			`/vehicles/${second.id}`
		]);
		expect(vehicleApi.deleteVehicle).not.toHaveBeenCalled();
	});

	test('names that differ only in case or spacing count as the same car: each links to its own page', async () => {
		const first = { id: 'civic-a', name: 'Family Civic', people: 1 };
		const second = { id: 'civic-b', name: ' family  CIVIC ', people: 1 };
		authApi.getDeletionPreview.mockResolvedValue(sharing(first, second));
		vehicleApi.getVehicles.mockResolvedValue([
			vehicle(first.id, { nickname: first.name, make: 'Honda', model: 'Civic' }),
			vehicle(second.id, { nickname: second.name, make: 'Honda', model: 'Civic' })
		]);
		await atStepTwo();

		expect(screen.getAllByTestId('delete-account-shared-car')).toHaveLength(2);
		expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull();
		expect(
			screen
				.getAllByRole('link', { name: /to delete it$/ })
				.map(link => link.getAttribute('href'))
				.sort()
		).toEqual([`/vehicles/${first.id}`, `/vehicles/${second.id}`]);
	});

	test('two cars whose long names differ only past where the row truncates both keep Delete', async () => {
		const stem = 'The long-distance family road trip Honda Civic we take to the coast every summer';
		const first = { id: 'civic-a', name: `${stem} one`, people: 1 };
		const second = { id: 'civic-b', name: `${stem} two`, people: 1 };
		authApi.getDeletionPreview.mockResolvedValue(sharing(first, second));
		vehicleApi.getVehicles.mockResolvedValue([
			vehicle(first.id, { nickname: first.name, make: 'Honda', model: 'Civic' }),
			vehicle(second.id, { nickname: second.name, make: 'Honda', model: 'Civic' })
		]);
		await atStepTwo();

		expect(
			screen.getByRole('button', { name: `Delete ${first.name} (2021 Honda Civic)` })
		).toBeInTheDocument();
		expect(
			screen.getByRole('button', { name: `Delete ${second.name} (2021 Honda Civic)` })
		).toBeInTheDocument();
		expect(screen.queryByRole('link', { name: /to delete it$/ })).toBeNull();
	});

	test('two cars that differ only by plate both keep Delete', async () => {
		const first = { id: 'civic-a', name: '2021 Honda Civic', people: 1 };
		const second = { id: 'civic-b', name: '2021 Honda Civic', people: 1 };
		authApi.getDeletionPreview.mockResolvedValue(sharing(first, second));
		vehicleApi.getVehicles.mockResolvedValue([
			vehicle(first.id, { make: 'Honda', model: 'Civic', licensePlate: 'AAA111' }),
			vehicle(second.id, { make: 'Honda', model: 'Civic', licensePlate: 'BBB222' })
		]);
		await atStepTwo();

		expect(
			screen.getByRole('button', { name: 'Delete 2021 Honda Civic (AAA111)' })
		).toBeInTheDocument();
		expect(
			screen.getByRole('button', { name: 'Delete 2021 Honda Civic (BBB222)' })
		).toBeInTheDocument();
		expect(screen.queryByRole('link', { name: /to delete it$/ })).toBeNull();
	});

	test('an archived car says to unarchive it first and links to its page instead of a hand-over', async () => {
		authApi.getDeletionPreview.mockResolvedValue(sharing(ROADSTER));
		vehicleApi.getVehicles.mockResolvedValue([
			vehicle(ROADSTER.id, { licensePlate: 'RD-2021', archivedAt: '2024-06-01T12:00:00.000Z' })
		]);
		await atStepTwo();

		const row = screen.getByTestId('delete-account-shared-car');
		expect(within(row).getByTestId('delete-account-car-note')).toHaveTextContent(
			"Archived cars can't be handed over. Unarchive it on its page first, or delete it."
		);
		expect(within(row).queryByRole('link', { name: /^Hand over/ })).toBeNull();
		expect(
			within(row).getByRole('link', { name: `Open car page for ${ROADSTER_LABEL}` })
		).toHaveAttribute('href', `/vehicles/${ROADSTER.id}`);
	});

	test('a car with only pending invitations says nobody can take it yet and points to its invitations', async () => {
		authApi.getDeletionPreview.mockResolvedValue(sharing(ROADSTER));
		shareApi.listForVehicle.mockResolvedValue([share(ROADSTER.id, 'pending')]);
		await atStepTwo();

		const row = screen.getByTestId('delete-account-shared-car');
		expect(within(row).getByTestId('delete-account-car-note')).toHaveTextContent(
			"Nobody has accepted an invitation to it yet, so there's nobody to hand it over to."
		);
		expect(within(row).queryByRole('link', { name: /^Hand over/ })).toBeNull();
		expect(
			within(row).getByRole('link', { name: `Manage invitations to ${ROADSTER_LABEL}` })
		).toHaveAttribute('href', `/vehicles/${ROADSTER.id}?tab=people`);
	});

	test('a car already offered says who it waits on', async () => {
		authApi.getDeletionPreview.mockResolvedValue(sharing(ROADSTER));
		transferApi.list.mockResolvedValue({
			...NO_TRANSFERS,
			offers: [
				{
					id: 'offer-1',
					vehicleId: ROADSTER.id,
					vehicleName: ROADSTER.name,
					direction: 'outgoing',
					personName: 'Friend',
					expiresAt: '2030-01-01T12:00:00.000Z',
					createdAt: '2024-06-01T12:00:00.000Z',
					oldOwnerStays: false,
					copyRoles: false,
					reminders: 'copy',
					copyInsuranceCosts: false,
					copyPhotos: false
				}
			]
		});
		await atStepTwo();

		const row = screen.getByTestId('delete-account-shared-car');
		expect(within(row).getByTestId('delete-account-car-note')).toHaveTextContent(
			'Handed over to Friend. It leaves this list once they accept.'
		);
		expect(
			within(row).getByRole('link', { name: `See hand-over of ${ROADSTER_LABEL}` })
		).toHaveAttribute('href', `/vehicles/${ROADSTER.id}?tab=people`);
	});

	test('step 2 is kept in the address, so coming back from a People tab returns to it with a fresh check', async () => {
		authApi.getDeletionPreview.mockResolvedValue(sharing(ROADSTER));
		await atStepTwo();
		expect(navigation.goto).toHaveBeenLastCalledWith('/settings/account/delete?step=2', {
			replace: true,
			reset: false
		});
		cleanup();

		vi.clearAllMocks();
		page.url = new URL('https://app.example/settings/account/delete?step=2');
		authApi.getDeletionPreview.mockResolvedValue(preview());
		render(DeleteAccountFlow);

		expect(screen.getByText('Step 2 of 3')).toBeInTheDocument();
		expect(continueButton()).toBeDisabled();
		expect(await screen.findByTestId('delete-account-no-shared')).toBeInTheDocument();
		expect(authApi.getDeletionPreview).toHaveBeenCalledTimes(1);
		expect(continueButton()).toBeEnabled();
	});

	test('Check again shows it is busy, picks up an accepted hand-over and moves focus to Continue', async () => {
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(ROADSTER));
		await atStepTwo();

		const pending = deferred<AccountDeletionPreview>();
		authApi.getDeletionPreview.mockReturnValueOnce(pending.promise);
		const checkAgain = screen.getByRole('button', { name: 'Check again' });
		checkAgain.focus();
		await fireEvent.click(checkAgain);
		const busy = await screen.findByRole('button', { name: 'Checking…' });
		expect(busy).toHaveAttribute('aria-disabled', 'true');
		expect(busy).toHaveAttribute('aria-busy', 'true');
		expect(busy).not.toBeDisabled();
		expect(busy).toHaveFocus();
		await fireEvent.click(busy);
		expect(authApi.getDeletionPreview).toHaveBeenCalledTimes(2);
		expect(continueButton()).toBeDisabled();

		pending.settle(preview());
		expect(await screen.findByTestId('delete-account-no-shared')).toHaveTextContent(
			'None of your cars are shared.'
		);
		expect(continueButton()).toBeEnabled();
		await waitFor(() => expect(continueButton()).toHaveFocus());
	});

	test('Check again keeps focus while it checks and after, when the car is still shared', async () => {
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(ROADSTER));
		await atStepTwo();

		const pending = deferred<AccountDeletionPreview>();
		authApi.getDeletionPreview.mockReturnValueOnce(pending.promise);
		const checkAgain = screen.getByRole('button', { name: 'Check again' });
		checkAgain.focus();
		await fireEvent.click(checkAgain);
		const busy = await screen.findByRole('button', { name: 'Checking…' });
		expect(busy).toBe(checkAgain);
		expect(busy).not.toBeDisabled();
		expect(busy).toHaveAttribute('aria-disabled', 'true');
		expect(busy).toHaveFocus();

		pending.settle(sharing(ROADSTER));
		expect(await screen.findByRole('button', { name: 'Check again' })).toBe(checkAgain);
		await tick();
		expect(checkAgain).toHaveFocus();
		expect(checkAgain).not.toHaveAttribute('aria-disabled');
		expect(screen.getByTestId('delete-account-shared-car')).toHaveTextContent(ROADSTER.name);
		expect(continueButton()).toBeDisabled();
	});

	test('a refresh that fails drops the old answer, so Continue waits for a good one', async () => {
		await mountLoaded();
		await continueTo(2);
		await continueTo(3);
		authApi.scheduleDeletion.mockRejectedValueOnce(
			new ApiError('Hand each shared car over', 409, undefined, 'SHARED_VEHICLES')
		);
		authApi.getDeletionPreview.mockRejectedValueOnce(new Error('offline'));
		await fireEvent.input(screen.getByLabelText('Type DELETE to confirm'), {
			target: { value: 'DELETE' }
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
		await fireEvent.click(
			within(await openedDialog()).getByRole('button', {
				name: 'Delete account'
			})
		);

		expect(await screen.findByText("Couldn't load your shared cars")).toBeInTheDocument();
		expect(screen.getByText('Step 2 of 3')).toBeInTheDocument();
		expect(screen.queryByTestId('delete-account-no-shared')).toBeNull();
		expect(continueButton()).toBeDisabled();
	});

	test('an older answer arriving late never brings back a car already deleted', async () => {
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(ROADSTER));
		await atStepTwo();

		const stale = deferred<AccountDeletionPreview>();
		authApi.getDeletionPreview.mockReturnValueOnce(stale.promise);
		await fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
		await screen.findByRole('button', { name: 'Checking…' });

		authApi.getDeletionPreview.mockResolvedValueOnce(preview());
		await fireEvent.click(screen.getByRole('button', { name: `Delete ${ROADSTER_LABEL}` }));
		const dialog = await openedDialog();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete car' }));
		expect(await screen.findByTestId('delete-account-no-shared')).toBeInTheDocument();

		stale.settle(sharing(ROADSTER));
		await waitFor(() => expect(transferApi.list).toHaveBeenCalledTimes(2));
		await Promise.allSettled(
			[vehicleApi.getVehicles, transferApi.list, shareApi.listForVehicle].flatMap(api =>
				api.mock.results.map(result => result.value)
			)
		);
		await tick();
		expect(screen.queryByTestId('delete-account-shared-car')).toBeNull();
		expect(continueButton()).toBeEnabled();
	});

	test('with no shared cars it says so and lets you continue', async () => {
		await mountLoaded();
		await continueTo(2);
		expect(screen.getByText('None of your cars are shared.')).toBeInTheDocument();
		expect(continueButton()).toBeEnabled();
		expect(vehicleApi.getVehicles).not.toHaveBeenCalled();
	});

	test('the delete confirmation says everything that goes now and that cancelling the account deletion will not restore it', async () => {
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(ROADSTER));
		await atStepTwo();

		const trigger = screen.getByRole('button', { name: `Delete ${ROADSTER_LABEL}` });
		trigger.focus();
		await fireEvent.click(trigger);
		const dialog = await openedDialog();
		expect(within(dialog).getByText(`Delete ${ROADSTER_LABEL}?`)).toBeInTheDocument();
		expect(dialog).toHaveTextContent(
			`${ROADSTER_LABEL} is deleted now, for you and everyone it's shared with or invited to: its expenses, photos, reminders, insurance terms, odometer and trip records. Cancelling account deletion won't restore it.`
		);

		authApi.getDeletionPreview.mockResolvedValueOnce(preview());
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete car' }));

		expect(await screen.findByText('None of your cars are shared.')).toBeInTheDocument();
		expect(vehicleApi.deleteVehicle).toHaveBeenCalledWith(ROADSTER.id);
		expect(appStore.removeVehicle).toHaveBeenCalledWith(ROADSTER.id);
		await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
		await waitFor(() => expect(continueButton()).toHaveFocus());
	});

	test('after deleting one of two cars, focus lands on the remaining car', async () => {
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(ROADSTER, CAMRY));
		await atStepTwo();

		const trigger = screen.getByRole('button', { name: `Delete ${ROADSTER_LABEL}` });
		trigger.focus();
		await fireEvent.click(trigger);
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(CAMRY));
		await fireEvent.click(within(await openedDialog()).getByRole('button', { name: 'Delete car' }));

		await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
		await waitFor(() =>
			expect(screen.getByRole('link', { name: `Hand over ${CAMRY_LABEL}` })).toHaveFocus()
		);
	});

	test('a failed car delete keeps the confirmation open and the car listed', async () => {
		authApi.getDeletionPreview.mockResolvedValue(sharing(ROADSTER));
		vehicleApi.deleteVehicle.mockRejectedValueOnce(new Error('offline'));
		await atStepTwo();

		await fireEvent.click(screen.getByRole('button', { name: `Delete ${ROADSTER_LABEL}` }));
		const dialog = await openedDialog();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete car' }));

		await waitFor(() =>
			expect(appStore.showError).toHaveBeenCalledWith(
				expect.stringContaining(`Couldn't delete ${ROADSTER_LABEL}.`)
			)
		);
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
		expect(screen.getByTestId('delete-account-shared-car')).toBeInTheDocument();
		expect(appStore.removeVehicle).not.toHaveBeenCalled();
	});
});

describe('step 3: typing DELETE, then confirming, schedules the deletion', () => {
	async function atStepThree() {
		await mountLoaded();
		await continueTo(2);
		await continueTo(3);
	}

	async function typeAndConfirm() {
		await fireEvent.input(screen.getByLabelText('Type DELETE to confirm'), {
			target: { value: 'DELETE' }
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
		const dialog = await openedDialog();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }));
	}

	test('the button waits for DELETE typed exactly, and only the confirmation schedules', async () => {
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
		expect(button.className).not.toMatch(/bg-destructive/);

		await fireEvent.click(button);
		const dialog = await openedDialog();
		expect(within(dialog).getByText('Delete your account?')).toBeInTheDocument();
		expect(dialog).toHaveTextContent(
			"Your account and everything listed in step 1 are deleted in 7 days, and every device you're signed in on is signed out now. Sign in again before then to cancel."
		);
		const confirm = within(dialog).getByRole('button', { name: 'Delete account' });
		expect(confirm.className).toMatch(/bg-destructive/);
		expect(authApi.scheduleDeletion).not.toHaveBeenCalled();

		await fireEvent.click(confirm);
		await waitFor(() =>
			expect(navigation.goto).toHaveBeenCalledWith('/auth?deletion_due=1767830400')
		);
		expect(authApi.scheduleDeletion).toHaveBeenCalledTimes(1);
	});

	test("the forced sign-out after scheduling keeps this device's unsynced writes", async () => {
		localStorage.setItem(`vroom_offline_vehicles:${USER.id}`, '[]');
		localStorage.setItem(`vroom_offline_expenses:${USER.id}`, JSON.stringify([QUEUED_EXPENSE]));
		await atStepThree();

		await typeAndConfirm();
		await waitFor(() =>
			expect(navigation.goto).toHaveBeenCalledWith('/auth?deletion_due=1767830400')
		);

		expect(authStore.isAuthenticated).toBe(false);
		expect(localStorage.getItem(`vroom_offline_vehicles:${USER.id}`)).toBeNull();
		expect(JSON.parse(localStorage.getItem(`vroom_offline_expenses:${USER.id}`) ?? '[]')).toEqual([
			QUEUED_EXPENSE
		]);
	});

	test('a car shared since step 2 sends you back there, still signed in, until a fresh check clears it', async () => {
		await atStepThree();
		authApi.scheduleDeletion.mockRejectedValueOnce(
			new ApiError('Hand each shared car over', 409, undefined, 'SHARED_VEHICLES')
		);
		authApi.getDeletionPreview.mockResolvedValueOnce(sharing(CAMRY));

		await typeAndConfirm();

		expect(await screen.findByTestId('delete-account-still-shared')).toBeInTheDocument();
		expect(screen.getByText('Step 2 of 3')).toBeInTheDocument();
		expect(await screen.findByText(CAMRY.name)).toBeInTheDocument();
		expect(authStore.isAuthenticated).toBe(true);
		await waitFor(() =>
			expect(screen.getByRole('heading', { name: 'Your shared cars' })).toHaveFocus()
		);

		authApi.getDeletionPreview.mockResolvedValueOnce(preview());
		await fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
		expect(await screen.findByTestId('delete-account-no-shared')).toBeInTheDocument();
		expect(screen.queryByTestId('delete-account-still-shared')).toBeNull();
		expect(continueButton()).toBeEnabled();
	});

	test('any other refusal shows inline, keeps you signed in and returns focus to the field', async () => {
		await atStepThree();
		authApi.scheduleDeletion.mockRejectedValueOnce(
			new ApiError(
				'Make someone else a full admin before this account is deleted',
				409,
				undefined,
				'LAST_ADMIN'
			)
		);

		await typeAndConfirm();

		expect(await screen.findByRole('alert')).toHaveTextContent('Make someone else a full admin');
		expect(screen.getByText('Step 3 of 3')).toBeInTheDocument();
		expect(authStore.isAuthenticated).toBe(true);
		expect(navigation.goto).not.toHaveBeenCalledWith(expect.stringContaining('/auth'));
		await waitFor(() => expect(screen.getByLabelText('Type DELETE to confirm')).toHaveFocus());
	});
});
