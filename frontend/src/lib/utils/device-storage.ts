const ASKED_KEY = 'vroom_storage_persist_asked';

export interface DeviceStorage {
	usage: number | null;
	quota: number | null;
	persisted: boolean | null;
	canAskToKeep: boolean;
}

function storageManager(): StorageManager | undefined {
	return typeof navigator === 'undefined' ? undefined : navigator.storage;
}

export async function keepDeviceData(): Promise<boolean> {
	const storage = storageManager();
	if (!storage?.persist) return false;
	try {
		if (await storage.persisted?.()) return true;
		return await storage.persist();
	} catch {
		return false;
	}
}

export async function keepDeviceDataOnce(): Promise<void> {
	try {
		if (localStorage.getItem(ASKED_KEY)) return;
		localStorage.setItem(ASKED_KEY, '1');
	} catch {
		return;
	}
	await keepDeviceData();
}

export async function readDeviceStorage(): Promise<DeviceStorage> {
	const storage = storageManager();
	const [estimate, persisted] = await Promise.all([
		storage?.estimate?.().catch(() => undefined),
		storage?.persisted?.().catch(() => null)
	]);
	return {
		usage: estimate?.usage ?? null,
		quota: estimate?.quota ?? null,
		persisted: persisted ?? null,
		canAskToKeep: !!storage?.persist
	};
}
