import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepDeviceData, keepDeviceDataOnce, readDeviceStorage } from '../device-storage';

type LocalStorageMock = Storage & { __reset: () => void };
const ls = window.localStorage as LocalStorageMock;

function stubStorage(manager: Partial<StorageManager> | undefined) {
	vi.stubGlobal('navigator', { ...navigator, storage: manager });
}

beforeEach(() => {
	ls.__reset();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('keeping this device’s data', () => {
	it('asks the browser once, and not again on later saves', async () => {
		const persist = vi.fn(async () => true);
		stubStorage({ persist, persisted: vi.fn(async () => false) });

		await keepDeviceDataOnce();
		await keepDeviceDataOnce();

		expect(persist).toHaveBeenCalledTimes(1);
	});

	it('does not ask when the data is already kept', async () => {
		const persist = vi.fn(async () => true);
		stubStorage({ persist, persisted: vi.fn(async () => true) });

		expect(await keepDeviceData()).toBe(true);
		expect(persist).not.toHaveBeenCalled();
	});

	it('reports no when the browser has no way to ask or refuses', async () => {
		stubStorage(undefined);
		expect(await keepDeviceData()).toBe(false);

		stubStorage({ persist: vi.fn(async () => Promise.reject(new Error('no'))) });
		expect(await keepDeviceData()).toBe(false);
	});
});

describe('readDeviceStorage', () => {
	it('reads usage, quota and whether the data is kept', async () => {
		stubStorage({
			estimate: vi.fn(async () => ({ usage: 1024, quota: 4096 })),
			persisted: vi.fn(async () => false),
			persist: vi.fn()
		});

		expect(await readDeviceStorage()).toEqual({
			usage: 1024,
			quota: 4096,
			persisted: false,
			canAskToKeep: true
		});
	});

	it('reports unknowns when the browser has no storage manager', async () => {
		stubStorage(undefined);

		expect(await readDeviceStorage()).toEqual({
			usage: null,
			quota: null,
			persisted: null,
			canAskToKeep: false
		});
	});
});
