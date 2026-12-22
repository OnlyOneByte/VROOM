import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type {
	GrantedShare,
	HandOverRules,
	SharedAccess,
	TransferOffer,
	TransferOverview,
	TransferRequest
} from '#lib/types/index.ts';

const sam = {
	id: 's1',
	vehicleId: 'v1',
	ownerId: 'u-me',
	sharedWithId: 'u-sam',
	sharedWithEmail: 'sam@example.com',
	sharedWithName: 'Sam',
	level: 'editor',
	status: 'accepted',
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z'
} as GrantedShare;

const listForVehicle = vi.fn<(vehicleId: string) => Promise<GrantedShare[]>>();
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: { listForVehicle: (id: string) => listForVehicle(id), decline: vi.fn() }
}));
vi.mock('#lib/services/permission-api.ts', () => ({
	permissionApi: {
		people: () => Promise.resolve([]),
		capabilities: () => Promise.resolve({ permissions: [], roles: [] })
	}
}));

const transfers = vi.hoisted(() => ({
	list: vi.fn<() => Promise<TransferOverview>>(),
	offer: vi.fn<(data: TransferRequest) => Promise<TransferOffer>>(),
	cancel: vi.fn<(id: string) => Promise<void>>(),
	decline: vi.fn<(id: string) => Promise<void>>(),
	accept: vi.fn<(id: string) => Promise<TransferOffer>>()
}));
vi.mock('#lib/services/transfer-api.ts', () => ({ transferApi: transfers }));

vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'u-me' } } }));
const showError = vi.fn<(message: string) => void>();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: (message: string) => showError(message) }
}));
const toastSuccess = vi.hoisted(() => vi.fn<(message: string) => void>());
vi.mock('svelte-sonner', () => ({ toast: { success: toastSuccess, info: vi.fn() } }));

import PeopleTab from '../PeopleTab.svelte';
import TransferNotices from '../TransferNotices.svelte';

const RULES: HandOverRules = {
	photosNotCopied: 'keep',
	copiedOriginals: 'keep',
	pendingInvites: 'move'
};
const choices = {
	oldOwnerStays: false,
	copyRoles: true,
	reminders: 'copy' as const,
	copyInsuranceCosts: false,
	copyPhotos: false
};
const offer = (extra: Partial<TransferOffer> = {}): TransferOffer => ({
	id: 't1',
	vehicleId: 'v1',
	vehicleName: 'Daily Driver',
	direction: 'outgoing',
	personName: 'Sam',
	toUserId: 'u-sam',
	expiresAt: '2026-01-08T12:00:00.000Z',
	createdAt: '2026-01-01T12:00:00.000Z',
	...choices,
	...extra
});
const overview = (extra: Partial<TransferOverview> = {}): TransferOverview => ({
	offers: [],
	photoCopies: [],
	rules: RULES,
	...extra
});

const onOwnerChanged = vi.fn();
function mount(sharedAccess?: SharedAccess) {
	return render(PeopleTab, {
		props: {
			vehicleId: 'v1',
			vehicleName: 'Daily Driver',
			sharedAccess,
			onShare: vi.fn(),
			onLeft: vi.fn(),
			managesSharing: !sharedAccess || sharedAccess.level === 'co_owner',
			onOwnerChanged
		}
	});
}

async function openHandOver() {
	await fireEvent.click(await screen.findByRole('button', { name: 'More for Sam' }));
	const menu = await screen.findByRole('dialog', { name: 'Actions for Sam' });
	await fireEvent.click(within(menu).getByRole('button', { name: 'Make owner… for Sam' }));
	return screen.findByRole('dialog', { name: 'Make Sam the owner of “Daily Driver”?' });
}

beforeEach(() => {
	listForVehicle.mockResolvedValue([sam]);
	transfers.list.mockResolvedValue(overview());
	transfers.offer.mockResolvedValue(offer());
	transfers.cancel.mockResolvedValue();
	transfers.decline.mockResolvedValue();
	transfers.accept.mockResolvedValue(offer({ direction: 'incoming' }));
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe('handing a car over', () => {
	test('the owner sends an offer with the defaults and the choices they changed', async () => {
		mount();
		const dialog = await openHandOver();

		expect(within(dialog).getByRole('switch', { name: 'Stay on as Co-owner' })).not.toBeChecked();
		expect(within(dialog).getByRole('radio', { name: /Copy them to Sam/ })).toBeChecked();
		expect(within(dialog).getByRole('radio', { name: /Give Sam a copy/ })).toBeChecked();
		expect(
			within(dialog).getByRole('switch', { name: 'Copy past insurance costs' })
		).not.toBeChecked();
		expect(
			within(dialog).getByRole('switch', { name: "Copy photos to Sam's storage" })
		).not.toBeChecked();
		expect(dialog).toHaveTextContent('You lose access to the car once Sam accepts.');
		expect(dialog).toHaveTextContent(
			"The car's photos stay in your storage, and Sam won't see them."
		);
		expect(dialog).toHaveTextContent(
			"Invitations for this car that haven't been answered move to Sam."
		);

		await fireEvent.click(within(dialog).getByRole('switch', { name: 'Stay on as Co-owner' }));
		await fireEvent.click(within(dialog).getByRole('radio', { name: /Just take this car out/ }));
		await fireEvent.click(
			within(dialog).getByRole('switch', { name: "Copy photos to Sam's storage" })
		);
		expect(dialog).toHaveTextContent('You keep access to the car as a Co-owner.');
		expect(dialog).toHaveTextContent(
			"The photos are copied to Sam's storage. Your copies stay in your storage."
		);

		transfers.list.mockResolvedValue(overview({ offers: [offer()] }));
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Send offer' }));

		expect(transfers.offer).toHaveBeenCalledWith({
			vehicleId: 'v1',
			toUserId: 'u-sam',
			oldOwnerStays: true,
			copyRoles: true,
			reminders: 'remove',
			copyInsuranceCosts: false,
			copyPhotos: true
		});
		const notice = await screen.findByTestId('transfer-outgoing');
		expect(notice).toHaveTextContent('Waiting for Sam to take over “Daily Driver”');
		await fireEvent.click(screen.getByRole('button', { name: 'More for Sam' }));
		const menu = await screen.findByRole('dialog', { name: 'Actions for Sam' });
		expect(within(menu).queryByRole('button', { name: /owner/ })).toBeNull();
	});

	test('the wording follows the rules the server sends', async () => {
		transfers.list.mockResolvedValue(
			overview({
				rules: { photosNotCopied: 'delete', copiedOriginals: 'delete', pendingInvites: 'cancel' }
			})
		);
		mount();
		const dialog = await openHandOver();

		expect(dialog).toHaveTextContent("The car's photos are deleted.");
		expect(dialog).toHaveTextContent(
			"Invitations for this car that haven't been answered are cancelled."
		);
		await fireEvent.click(
			within(dialog).getByRole('switch', { name: "Copy photos to Sam's storage" })
		);
		expect(dialog).toHaveTextContent(
			"The photos are copied to Sam's storage, then removed from yours."
		);
	});

	test('the owner is warned when photos from their own hand-over are not copied yet', async () => {
		transfers.list.mockResolvedValue(
			overview({
				photoCopies: [
					{
						transferId: 't0',
						vehicleId: 'v1',
						vehicleName: 'Daily Driver',
						direction: 'incoming',
						personName: 'Alex',
						copying: 0,
						stuck: 2
					}
				]
			})
		);
		mount();
		const dialog = await openHandOver();
		expect(within(dialog).queryByTestId('hand-over-copy-warning')).toBeNull();

		await fireEvent.click(
			within(dialog).getByRole('switch', { name: "Copy photos to Sam's storage" })
		);
		expect(within(dialog).getByTestId('hand-over-copy-warning')).toHaveTextContent(
			"2 photos from when you took over this car couldn't be copied to your storage, so Sam won't be able to open them."
		);
	});

	test('a refused offer keeps the dialog open and says why', async () => {
		transfers.offer.mockRejectedValue(new Error('Sam uses EUR and you use USD.'));
		mount();
		const dialog = await openHandOver();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Send offer' }));

		await waitFor(() =>
			expect(showError).toHaveBeenCalledWith(expect.stringContaining("Couldn't send the offer."))
		);
		expect(screen.getByRole('dialog', { name: /Make Sam the owner/ })).toBeInTheDocument();
	});

	test('the owner can withdraw a pending offer', async () => {
		transfers.list.mockResolvedValue(overview({ offers: [offer()] }));
		mount();
		await fireEvent.click(
			await screen.findByRole('button', { name: 'Cancel offer for “Daily Driver”' })
		);

		expect(transfers.cancel).toHaveBeenCalledWith('t1');
		await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Offer withdrawn'));
	});

	test('an archived car cannot be handed over', async () => {
		render(PeopleTab, {
			props: {
				vehicleId: 'v1',
				vehicleName: 'Daily Driver',
				onShare: vi.fn(),
				onLeft: vi.fn(),
				managesSharing: true,
				archived: true
			}
		});
		await waitFor(() => expect(transfers.list).toHaveBeenCalled());
		await fireEvent.click(await screen.findByRole('button', { name: 'More for Sam' }));
		const menu = await screen.findByRole('dialog', { name: 'Actions for Sam' });
		expect(within(menu).queryByRole('button', { name: /owner/ })).toBeNull();
	});

	test('a co-owner who manages sharing cannot hand the car over', async () => {
		mount({ level: 'co_owner', sharedBy: 'Alex', shareId: 'share-me' });
		await fireEvent.click(await screen.findByRole('button', { name: 'More for Sam' }));
		const menu = await screen.findByRole('dialog', { name: 'Actions for Sam' });
		expect(within(menu).queryByRole('button', { name: /owner/ })).toBeNull();
	});
});

describe('receiving a car', () => {
	const incoming = offer({
		direction: 'incoming',
		personName: 'Alex',
		toUserId: undefined,
		copyPhotos: true,
		pendingInvites: 2
	});

	test('the recipient sees what comes with the car and accepts it', async () => {
		transfers.list.mockResolvedValue(overview({ offers: [incoming] }));
		mount({ level: 'editor', sharedBy: 'Alex', shareId: 'share-me' });

		const card = await screen.findByTestId('transfer-incoming');
		expect(card).toHaveTextContent('Alex wants to make you the owner of “Daily Driver”');
		expect(card).toHaveTextContent('Alex will no longer have access.');
		expect(card).toHaveTextContent('Its photos are copied to your photo storage');
		expect(card).toHaveTextContent('2 open invitations for this car will be yours to manage.');

		await fireEvent.click(within(card).getByRole('button', { name: 'Accept “Daily Driver”' }));
		expect(transfers.accept).toHaveBeenCalledWith('t1');
		await waitFor(() => expect(onOwnerChanged).toHaveBeenCalled());
		expect(toastSuccess).toHaveBeenCalledWith('You now own “Daily Driver”');
	});

	test('moved invitations are not mentioned when the rules cancel them', async () => {
		transfers.list.mockResolvedValue(
			overview({ offers: [incoming], rules: { ...RULES, pendingInvites: 'cancel' } })
		);
		mount({ level: 'editor', sharedBy: 'Alex', shareId: 'share-me' });
		expect(await screen.findByTestId('transfer-incoming')).not.toHaveTextContent('invitation');
	});

	test('the recipient can decline, and a failed accept says why', async () => {
		transfers.list.mockResolvedValue(overview({ offers: [incoming] }));
		transfers.accept.mockRejectedValue(new Error('Connect photo storage in Settings first'));
		mount({ level: 'editor', sharedBy: 'Alex', shareId: 'share-me' });
		const card = await screen.findByTestId('transfer-incoming');

		await fireEvent.click(within(card).getByRole('button', { name: 'Accept “Daily Driver”' }));
		await waitFor(() =>
			expect(showError).toHaveBeenCalledWith(expect.stringContaining("Couldn't accept the offer."))
		);
		expect(onOwnerChanged).not.toHaveBeenCalled();

		await fireEvent.click(within(card).getByRole('button', { name: 'Decline “Daily Driver”' }));
		expect(transfers.decline).toHaveBeenCalledWith('t1');
	});

	test('both people see how the photo copy is going', async () => {
		const copy = {
			transferId: 't0',
			vehicleId: 'v1',
			vehicleName: 'Daily Driver',
			personName: 'Sam',
			copying: 3,
			stuck: 0
		};
		transfers.list.mockResolvedValue(
			overview({
				photoCopies: [
					{ ...copy, direction: 'outgoing' },
					{ ...copy, transferId: 't9', direction: 'incoming', copying: 0, stuck: 1 }
				]
			})
		);
		mount({ level: 'co_owner', sharedBy: 'Sam', shareId: 'share-me' });

		expect(await screen.findByTestId('photo-copy-copying')).toHaveTextContent(
			"Copying 3 photos of “Daily Driver” to Sam's storage."
		);
		expect(screen.getByTestId('photo-copy-stuck')).toHaveTextContent(
			"1 photo of “Daily Driver” couldn't be copied to your storage."
		);
	});

	test('offers for other cars stay off this car', async () => {
		transfers.list.mockResolvedValue(overview({ offers: [{ ...incoming, vehicleId: 'v2' }] }));
		mount({ level: 'editor', sharedBy: 'Alex', shareId: 'share-me' });
		await waitFor(() => expect(transfers.list).toHaveBeenCalled());
		expect(screen.queryByTestId('transfer-incoming')).toBeNull();
	});

	test('a failed load offers a retry that loads the offers again', async () => {
		transfers.list.mockRejectedValueOnce(new Error('offline'));
		transfers.list.mockResolvedValue(overview({ offers: [incoming] }));
		mount({ level: 'editor', sharedBy: 'Alex', shareId: 'share-me' });
		const title = await screen.findByText("Couldn't load ownership offers");
		const card = title.closest<HTMLElement>('[data-slot="load-error-card"]')!;

		await fireEvent.click(within(card).getByRole('button', { name: /Retry/ }));
		expect(await screen.findByTestId('transfer-incoming')).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load ownership offers")).toBeNull();
	});
});

describe('two hand-overs at once', () => {
	const incoming = offer({ direction: 'incoming', personName: 'Alex', toUserId: undefined });
	const outgoing = offer({ id: 't2', vehicleId: 'v2', vehicleName: 'Weekend Car' });

	test('each offer names its own car, and answering one leaves the other to answer', async () => {
		let finishDecline = () => {};
		transfers.decline.mockImplementation(
			() => new Promise<void>(resolve => (finishDecline = resolve))
		);
		transfers.list.mockResolvedValue(overview({ offers: [incoming, outgoing] }));
		render(TransferNotices);

		const received = await screen.findByTestId('transfer-incoming');
		const sent = screen.getByTestId('transfer-outgoing');
		expect(received).toHaveTextContent('Alex wants to make you the owner of “Daily Driver”');
		expect(received).not.toHaveTextContent('Weekend Car');
		expect(sent).toHaveTextContent('Waiting for Sam to take over “Weekend Car”');
		expect(sent).not.toHaveTextContent('Daily Driver');

		await fireEvent.click(within(received).getByRole('button', { name: 'Decline “Daily Driver”' }));
		const cancelSent = within(sent).getByRole('button', { name: 'Cancel offer for “Weekend Car”' });
		expect(cancelSent).toHaveAttribute('aria-disabled', 'true');
		await fireEvent.click(cancelSent);
		expect(transfers.cancel).not.toHaveBeenCalled();
		expect(transfers.decline).toHaveBeenCalledExactlyOnceWith('t1');

		transfers.list.mockResolvedValue(overview({ offers: [outgoing] }));
		finishDecline();
		await waitFor(() => expect(screen.queryByTestId('transfer-incoming')).toBeNull());
		const stillSent = screen.getByTestId('transfer-outgoing');
		const cancel = within(stillSent).getByRole('button', {
			name: 'Cancel offer for “Weekend Car”'
		});
		expect(cancel).not.toHaveAttribute('aria-disabled');

		await fireEvent.click(cancel);
		expect(transfers.cancel).toHaveBeenCalledExactlyOnceWith('t2');
		await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Offer withdrawn'));
		expect(toastSuccess).toHaveBeenCalledWith('Offer declined');
	});
});
