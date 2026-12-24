import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { DeviceStorage } from '#lib/utils/device-storage.ts';

const { device } = vi.hoisted(() => ({
	device: {
		read: vi.fn<() => Promise<DeviceStorage>>(),
		keep: vi.fn<() => Promise<boolean>>(),
		photos: vi.fn<() => Promise<{ count: number; bytes: number }>>(),
		remove: vi.fn(async (_owner: string, _options: { keepUnsynced: boolean }) => {}),
		choose: vi.fn(async (_purpose: string) => 'none')
	}
}));

vi.mock('#lib/utils/device-storage.ts', () => ({
	readDeviceStorage: () => device.read(),
	keepDeviceData: () => device.keep()
}));
vi.mock('#lib/utils/sync/outbox-photos.ts', () => ({
	queuedPhotoTotals: () => device.photos()
}));
vi.mock('#lib/utils/device-data.ts', () => ({
	removeDeviceData: (owner: string, options: { keepUnsynced: boolean }) =>
		device.remove(owner, options)
}));
vi.mock('#lib/utils/sign-out.ts', () => ({
	chooseForUnsynced: (purpose: string) => device.choose(purpose)
}));
vi.mock('#lib/stores/auth.svelte.ts', () => ({
	authStore: { user: { id: 'u1' } }
}));
const showError = vi.hoisted(() => vi.fn());
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { showError } }));

const DeviceStorageCard = (await import('../DeviceStorageCard.svelte')).default;
const REMOVE = { name: "Remove this device's data" };

const MB = 1024 * 1024;
const KEEP_IT = /^Keep it: ask the browser not to clear VROOM's data on this device$/;

function reading(overrides: Partial<DeviceStorage> = {}): DeviceStorage {
	return { usage: 12 * MB, quota: 2048 * MB, persisted: false, canAskToKeep: true, ...overrides };
}

beforeEach(() => {
	device.read.mockResolvedValue(reading());
	device.keep.mockResolvedValue(true);
	device.photos.mockResolvedValue({ count: 0, bytes: 0 });
	device.choose.mockResolvedValue('none');
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe('DeviceStorageCard', () => {
	test('shows how much space VROOM uses and that the browser may clear it', async () => {
		render(DeviceStorageCard);

		expect(await screen.findByTestId('device-storage-usage')).toHaveTextContent(
			'VROOM uses 12.0 MB of the 2.0 GB this browser allows. The browser may clear it if the device runs low on space.'
		);
		expect(screen.queryByTestId('device-storage-photos')).not.toBeInTheDocument();
	});

	test('Keep it asks the browser, then shows the data is kept and moves focus to that text', async () => {
		render(DeviceStorageCard);
		const button = await screen.findByRole('button', { name: KEEP_IT });
		expect(button).toHaveTextContent('Keep it');
		device.read.mockResolvedValue(reading({ persisted: true }));

		await fireEvent.click(button);

		expect(device.keep).toHaveBeenCalledTimes(1);
		const usage = await screen.findByText(/The browser keeps it even when the device runs low/);
		expect(usage).toBeVisible();
		await vi.waitFor(() => expect(usage).toHaveFocus());
		expect(screen.queryByRole('button', { name: KEEP_IT })).not.toBeInTheDocument();
	});

	test('says so when the browser refuses', async () => {
		device.keep.mockResolvedValue(false);
		render(DeviceStorageCard);

		await fireEvent.click(await screen.findByRole('button', { name: KEEP_IT }));

		expect(await screen.findByRole('status')).toHaveTextContent("The browser didn't allow it.");
	});

	test('lists photos waiting to upload', async () => {
		device.photos.mockResolvedValue({ count: 3, bytes: 5 * MB });
		render(DeviceStorageCard);

		expect(await screen.findByTestId('device-storage-photos')).toHaveTextContent(
			'3 photos (5.0 MB) waiting to upload.'
		);
	});

	test('explains when the browser does not report usage, and offers nothing it cannot do', async () => {
		device.read.mockResolvedValue(
			reading({ usage: null, quota: null, persisted: null, canAskToKeep: false })
		);
		render(DeviceStorageCard);

		expect(await screen.findByTestId('device-storage-usage')).toHaveTextContent(
			"This browser doesn't report how much space VROOM uses."
		);
		expect(screen.queryByRole('button', { name: KEEP_IT })).not.toBeInTheDocument();
	});
});

describe("Remove this device's data", () => {
	test('with nothing unsynced, asks once, then removes everything and says so', async () => {
		render(DeviceStorageCard);

		await fireEvent.click(await screen.findByRole('button', REMOVE));
		const confirm = await screen.findByRole('alertdialog');
		expect(confirm).toHaveTextContent('Your account and everything in it stay as they are.');
		expect(confirm).toHaveTextContent(
			"the choices it remembers for you here, like your last import's units and date order"
		);
		expect(device.remove).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

		await vi.waitFor(() =>
			expect(device.remove).toHaveBeenCalledWith('u1', { keepUnsynced: false })
		);
		expect(await screen.findByRole('status')).toHaveTextContent("Removed this device's data.");
	});

	test('Cancel removes nothing', async () => {
		render(DeviceStorageCard);

		await fireEvent.click(await screen.findByRole('button', REMOVE));
		await fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

		await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
		expect(device.remove).not.toHaveBeenCalled();
	});

	test.each([
		['keep', true],
		['remove', false]
	])('with unsynced items, the %s answer decides whether they stay', async (answer, keep) => {
		device.choose.mockResolvedValue(answer);
		render(DeviceStorageCard);

		await fireEvent.click(await screen.findByRole('button', REMOVE));

		await vi.waitFor(() =>
			expect(device.remove).toHaveBeenCalledWith('u1', { keepUnsynced: keep })
		);
		expect(device.choose).toHaveBeenCalledWith('remove');
	});

	test('with unsynced items, Cancel removes nothing', async () => {
		device.choose.mockResolvedValue('cancel');
		render(DeviceStorageCard);

		await fireEvent.click(await screen.findByRole('button', REMOVE));

		await vi.waitFor(() => expect(device.choose).toHaveBeenCalled());
		expect(device.remove).not.toHaveBeenCalled();
		expect(screen.getByRole('button', REMOVE)).toBeEnabled();
	});
});

test("says so when it can't check for unsynced items, and the button works again", async () => {
	device.choose.mockRejectedValue(new Error('Failed to fetch dynamically imported module'));
	render(DeviceStorageCard);

	await fireEvent.click(await screen.findByRole('button', REMOVE));

	await vi.waitFor(() =>
		expect(showError).toHaveBeenCalledWith(
			expect.stringMatching(/^Couldn't remove this device's data\./)
		)
	);
	expect(device.remove).not.toHaveBeenCalled();
	expect(screen.getByRole('button', REMOVE)).toBeEnabled();
});
