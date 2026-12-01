import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { load, setupAutoSync, requestAutoSync, addNotification, dismissToast } = vi.hoisted(() => ({
	load: { failures: 0, gate: null as Promise<void> | null },
	setupAutoSync: vi.fn(),
	requestAutoSync: vi.fn(),
	addNotification: vi.fn(),
	dismissToast: vi.fn()
}));

async function syncManagerModule() {
	if (load.gate) await load.gate;
	if (load.failures > 0) {
		load.failures -= 1;
		throw new Error('Failed to fetch dynamically imported module');
	}
	return { syncManager: { setupAutoSync, requestAutoSync } };
}

vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { addNotification, dismissToast } }));

const { SYNC_RETRY_MS, LOAD_FAILURES_BEFORE_RELOAD, RELOAD_TOAST_ID, SYNC_WAIT_CAP_MS } =
	await import('../sync-loader');

let onlineStatus: (typeof import('#lib/stores/offline.svelte.ts'))['onlineStatus'];
let startAutoSync: (typeof import('../sync-loader'))['startAutoSync'];
let withSyncManager: (typeof import('../sync-loader'))['withSyncManager'];
let promptNewVersion: (typeof import('../sync-loader'))['promptNewVersion'];

const unhandled = vi.fn();

beforeEach(async () => {
	vi.resetModules();
	vi.doMock('../sync-manager', syncManagerModule);
	({ onlineStatus } = await import('#lib/stores/offline.svelte.ts'));
	({ startAutoSync, withSyncManager, promptNewVersion } = await import('../sync-loader'));
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
	vi.mocked(window.addEventListener).mockClear();
	vi.mocked(window.removeEventListener).mockClear();
	setupAutoSync.mockClear();
	requestAutoSync.mockClear();
	addNotification.mockClear();
	dismissToast.mockClear();
	unhandled.mockClear();
	onlineStatus.current = true;
	process.on('unhandledRejection', unhandled);
});

afterEach(() => {
	process.off('unhandledRejection', unhandled);
	load.failures = 0;
	load.gate = null;
	vi.useRealTimers();
});

async function settle() {
	for (let i = 0; i < 20; i++) {
		await vi.advanceTimersByTimeAsync(0);
		await new Promise(resolve => setImmediate(resolve));
	}
}

async function nextRetry() {
	await vi.advanceTimersByTimeAsync(SYNC_RETRY_MS);
	await settle();
}

function onlineHandler(): () => void {
	const calls = vi.mocked(window.addEventListener).mock.calls;
	const handler = calls.filter(([type]) => type === 'online').at(-1)?.[1];
	expect(handler).toBeTypeOf('function');
	return handler as () => void;
}

async function comeBackOnline() {
	onlineStatus.current = true;
	onlineHandler()();
	await settle();
}

describe('startAutoSync', () => {
	it('sets up auto-sync once the sync code loads, and only once', async () => {
		const stop = startAutoSync();
		await settle();
		expect(setupAutoSync).toHaveBeenCalledTimes(1);
		await nextRetry();
		await comeBackOnline();
		expect(setupAutoSync).toHaveBeenCalledTimes(1);
		expect(window.removeEventListener).toHaveBeenCalledWith('online', onlineHandler());
		stop();
	});

	it('retries on its timer when the load fails while online, then sets up auto-sync', async () => {
		load.failures = 1;
		const stop = startAutoSync();
		await settle();
		expect(load.failures).toBe(0);
		expect(setupAutoSync).not.toHaveBeenCalled();
		await nextRetry();
		expect(setupAutoSync).toHaveBeenCalledTimes(1);
		expect(addNotification).not.toHaveBeenCalled();
		stop();
	});

	it('retries when the device comes back online', async () => {
		load.failures = 1;
		onlineStatus.current = false;
		const stop = startAutoSync();
		await settle();
		expect(load.failures).toBe(0);
		await comeBackOnline();
		expect(setupAutoSync).toHaveBeenCalledTimes(1);
		stop();
	});

	it('asks for a reload instead of retrying forever when the sync code keeps failing online', async () => {
		load.failures = 100;
		const stop = startAutoSync();
		await settle();
		for (let i = 1; i < LOAD_FAILURES_BEFORE_RELOAD; i++) await nextRetry();
		expect(addNotification).toHaveBeenCalledTimes(1);
		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'warning',
				toastId: RELOAD_TOAST_ID,
				duration: Number.POSITIVE_INFINITY,
				action: expect.objectContaining({ label: 'Reload' })
			})
		);
		const left = load.failures;
		const handler = onlineHandler();
		for (let i = 0; i < 5; i++) await nextRetry();
		handler();
		await settle();
		expect(load.failures).toBe(left);
		expect(addNotification).toHaveBeenCalledTimes(1);
		expect(setupAutoSync).not.toHaveBeenCalled();
		expect(window.removeEventListener).toHaveBeenCalledWith('online', handler);
		stop();
	});

	it('does not count failures while offline toward the reload prompt', async () => {
		load.failures = 100;
		onlineStatus.current = false;
		const stop = startAutoSync();
		await settle();
		for (let i = 0; i < LOAD_FAILURES_BEFORE_RELOAD + 2; i++) await nextRetry();
		expect(load.failures).toBe(100 - (LOAD_FAILURES_BEFORE_RELOAD + 3));
		expect(addNotification).not.toHaveBeenCalled();
		stop();
	});

	it('stops retrying once stopped', async () => {
		load.failures = 1;
		const stop = startAutoSync();
		await settle();
		const handler = onlineHandler();
		stop();
		await nextRetry();
		handler();
		await settle();
		expect(setupAutoSync).not.toHaveBeenCalled();
		expect(window.removeEventListener).toHaveBeenCalledWith('online', handler);
	});
});

describe('withSyncManager', () => {
	it('runs the action once the sync code loads', async () => {
		withSyncManager(manager => manager.requestAutoSync());
		await settle();
		expect(requestAutoSync).toHaveBeenCalledTimes(1);
	});

	it('resolves only after the action has run, so a save can start the sync before it navigates', async () => {
		let ranFirst = false;
		await withSyncManager(() => {
			ranFirst = true;
		});
		expect(ranFirst).toBe(true);
	});

	it('stops waiting for a hung load after the cap, and still runs the action once it loads', async () => {
		let release = () => {};
		load.gate = new Promise(resolve => {
			release = resolve;
		});
		let done = false;
		void withSyncManager(manager => manager.requestAutoSync()).then(() => {
			done = true;
		});
		await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS - 1);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toBe(true);
		expect(requestAutoSync).not.toHaveBeenCalled();
		release();
		await settle();
		expect(requestAutoSync).toHaveBeenCalledTimes(1);
	});

	it('swallows a failed load instead of leaving an unhandled rejection', async () => {
		load.failures = 1;
		await expect(withSyncManager(manager => manager.requestAutoSync())).resolves.toBeUndefined();
		await settle();
		expect(load.failures).toBe(0);
		expect(requestAutoSync).not.toHaveBeenCalled();
		expect(unhandled).not.toHaveBeenCalled();
	});

	it('after the reload prompt, a later successful load sets up auto-sync again and closes the prompt', async () => {
		load.failures = LOAD_FAILURES_BEFORE_RELOAD;
		startAutoSync();
		await settle();
		for (let i = 1; i < LOAD_FAILURES_BEFORE_RELOAD; i++) await nextRetry();
		expect(addNotification).toHaveBeenCalledTimes(1);
		expect(setupAutoSync).not.toHaveBeenCalled();

		await withSyncManager(manager => manager.requestAutoSync());
		expect(setupAutoSync).toHaveBeenCalledTimes(1);
		expect(dismissToast).toHaveBeenCalledWith(RELOAD_TOAST_ID);
		expect(requestAutoSync).toHaveBeenCalledTimes(1);

		await withSyncManager(manager => manager.requestAutoSync());
		expect(setupAutoSync).toHaveBeenCalledTimes(1);
		expect(dismissToast).toHaveBeenCalledTimes(1);
	});
});

describe('promptNewVersion', () => {
	it('shows one lasting Reload prompt in the shared reload toast, however often it is called', () => {
		promptNewVersion();
		promptNewVersion();
		expect(addNotification).toHaveBeenCalledTimes(1);
		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({
				message: 'A new version of VROOM is ready.',
				toastId: RELOAD_TOAST_ID,
				duration: Number.POSITIVE_INFINITY,
				action: expect.objectContaining({ label: 'Reload' })
			})
		);
	});

	it('stays up when the sync code loads after the reload prompt, and auto-sync still starts', async () => {
		load.failures = LOAD_FAILURES_BEFORE_RELOAD;
		startAutoSync();
		await settle();
		for (let i = 1; i < LOAD_FAILURES_BEFORE_RELOAD; i++) await nextRetry();
		promptNewVersion();

		await withSyncManager(manager => manager.requestAutoSync());
		expect(setupAutoSync).toHaveBeenCalledTimes(1);
		expect(dismissToast).not.toHaveBeenCalled();
	});

	it('keeps its text when the sync code then keeps failing, and auto-sync still starts later', async () => {
		promptNewVersion();
		load.failures = LOAD_FAILURES_BEFORE_RELOAD;
		startAutoSync();
		await settle();
		for (let i = 1; i < LOAD_FAILURES_BEFORE_RELOAD; i++) await nextRetry();
		expect(addNotification).toHaveBeenCalledTimes(1);
		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'A new version of VROOM is ready.' })
		);

		await withSyncManager(manager => manager.requestAutoSync());
		expect(setupAutoSync).toHaveBeenCalledTimes(1);
		expect(dismissToast).not.toHaveBeenCalled();
	});
});
