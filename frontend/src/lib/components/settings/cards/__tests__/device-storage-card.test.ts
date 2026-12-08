import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { DeviceStorage } from '#lib/utils/device-storage.ts';

const { device } = vi.hoisted(() => ({
	device: {
		read: vi.fn<() => Promise<DeviceStorage>>(),
		keep: vi.fn<() => Promise<boolean>>(),
		photos: vi.fn<() => Promise<{ count: number; bytes: number }>>()
	}
}));

vi.mock('#lib/utils/device-storage.ts', () => ({
	readDeviceStorage: () => device.read(),
	keepDeviceData: () => device.keep()
}));
vi.mock('#lib/utils/offline-storage.ts', () => ({
	queuedPhotoTotals: () => device.photos()
}));

const DeviceStorageCard = (await import('../DeviceStorageCard.svelte')).default;

const MB = 1024 * 1024;
const KEEP_IT = /^Keep it: ask the browser not to clear VROOM's data on this device$/;

function reading(overrides: Partial<DeviceStorage> = {}): DeviceStorage {
	return { usage: 12 * MB, quota: 2048 * MB, persisted: false, canAskToKeep: true, ...overrides };
}

beforeEach(() => {
	device.read.mockResolvedValue(reading());
	device.keep.mockResolvedValue(true);
	device.photos.mockResolvedValue({ count: 0, bytes: 0 });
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
		expect(screen.queryByRole('button')).not.toBeInTheDocument();
	});
});
