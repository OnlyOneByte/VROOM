import { resolve } from 'node:path';
import * as nodeTimers from 'node:timers';
import { render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { resetBetweenFiles, captureFileState } from '../reset-between-files';
import Marker from './__fixtures__/Marker.svelte';

type ModuleNode = { imports: Set<string> };
type WorkerState = {
	config: { isolate: boolean; setupFiles: string[] };
	evaluatedModules: { getModuleById(id: string): ModuleNode | undefined };
};

const WORKER_STATE_KEY = '__vitest_worker__';
const SETUP_FILE = resolve(import.meta.dirname, '../../test-setup.ts');
const RESET_HELPER = resolve(import.meta.dirname, '../reset-between-files.ts');

function workerState(): WorkerState {
	return (globalThis as unknown as Record<string, WorkerState>)[WORKER_STATE_KEY]!;
}

describe('test files share a worker, so each file starts from a reset', () => {
	it('the suite runs without per-file isolation and resets in the setup file', () => {
		const { config, evaluatedModules } = workerState();
		expect(config.isolate).toBe(false);
		expect(config.setupFiles).toContain(SETUP_FILE);
		expect([...(evaluatedModules.getModuleById(SETUP_FILE)?.imports ?? [])]).toContain(
			RESET_HELPER
		);
	});

	it('an app module evaluated before the reset is evaluated afresh after it', async () => {
		const before = await import('./__fixtures__/module-counter');
		before.counter.value = 5;

		resetBetweenFiles(SETUP_FILE);

		const after = await import('./__fixtures__/module-counter');
		expect(after.counter).not.toBe(before.counter);
		expect(after.counter.value).toBe(0);
	});

	it('a module still loading when the reset runs is loaded afresh afterwards', async () => {
		const signals = globalThis as unknown as { slowModuleStarted?: () => void };
		const started = new Promise<void>(resolve => (signals.slowModuleStarted = resolve));
		const loading = import('./__fixtures__/slow-module');
		await started;
		delete signals.slowModuleStarted;

		resetBetweenFiles(SETUP_FILE);

		const fresh = await import('./__fixtures__/slow-module');
		expect(fresh.counter).not.toBe((await loading).counter);
	});

	it('a third-party module keeps its one instance across the reset', async () => {
		const before = await import('svelte');

		resetBetweenFiles(SETUP_FILE);

		expect(await import('svelte')).toBe(before);
	});

	it('fake timers, stubbed globals and stubbed env values do not survive the reset', () => {
		vi.useFakeTimers();
		vi.stubGlobal('vroomIsolationLeak', 1);
		vi.stubEnv('VROOM_ISOLATION_LEAK', '1');

		resetBetweenFiles(SETUP_FILE);

		expect(vi.isFakeTimers()).toBe(false);
		expect('vroomIsolationLeak' in globalThis).toBe(false);
		expect(import.meta.env['VROOM_ISOLATION_LEAK']).toBeUndefined();
	});

	it('timer functions a restored spy left pointing at fake timers are real again', () => {
		const realSetTimeout = globalThis.setTimeout;
		vi.useFakeTimers();
		const fakeSetTimeout = globalThis.setTimeout;
		vi.useRealTimers();
		globalThis.setTimeout = fakeSetTimeout;

		resetBetweenFiles(SETUP_FILE);

		expect(globalThis.setTimeout).not.toBe(fakeSetTimeout);
		expect(globalThis.setTimeout).toBe(nodeTimers.setTimeout);
		globalThis.setTimeout = realSetTimeout;
	});

	it('fails loudly when Vitest stops exposing its module graph', () => {
		const globals = globalThis as unknown as Record<string, unknown>;
		const state = globals[WORKER_STATE_KEY];
		let error: unknown;
		globals[WORKER_STATE_KEY] = {};
		try {
			resetBetweenFiles(SETUP_FILE);
		} catch (thrown) {
			error = thrown;
		} finally {
			globals[WORKER_STATE_KEY] = state;
		}
		expect(error).toBeInstanceOf(Error);
	});

	it('timers and animation frames still pending when a file ends never run', async () => {
		const restoreFileState = captureFileState();
		const leftoverWork = vi.fn();
		setTimeout(leftoverWork, 20);
		setInterval(leftoverWork, 20);
		requestAnimationFrame(leftoverWork);

		await restoreFileState();

		await new Promise(resolve => setTimeout(resolve, 100));
		expect(leftoverWork).not.toHaveBeenCalled();
	});

	it('a timer that already ran or was cleared is left alone, and timers work after release', async () => {
		const restoreFileState = captureFileState();
		const ran = await new Promise<boolean>(resolve => setTimeout(() => resolve(true), 5));
		clearInterval(setInterval(() => {}, 5));

		await restoreFileState();

		expect(ran).toBe(true);
		expect(await new Promise<boolean>(resolve => setTimeout(() => resolve(true), 5))).toBe(true);
	});

	it('window methods and globals a file replaces are put back when it ends', async () => {
		const restoreFileState = captureFileState();
		const dispatchEvent = window.dispatchEvent;
		const fetch = globalThis.fetch;
		window.dispatchEvent = new EventTarget().dispatchEvent;
		globalThis.fetch = vi.fn();

		await restoreFileState();

		expect(window.dispatchEvent).toBe(dispatchEvent);
		expect(globalThis.fetch).toBe(fetch);
	});

	it('a location a file replaces is put back when the file ends', async () => {
		const restoreFileState = captureFileState();
		const realLocation = window.location;
		Object.defineProperty(window, 'location', { value: { assign: vi.fn() }, writable: true });

		await restoreFileState();

		expect(window.location).toBe(realLocation);
		expect(window.location.pathname).toBe('/');
	});

	it('a page a file navigated to is left, so the next file starts at /', () => {
		history.pushState(null, '', '/admin/audit?page=2');

		resetBetweenFiles(SETUP_FILE);

		expect(location.pathname).toBe('/');
		expect(location.search).toBe('');
	});

	it('nodes and attributes a file leaves on the page are cleared', () => {
		const leftover = document.createElement('div');
		leftover.setAttribute('role', 'alertdialog');
		document.body.append(leftover);
		document.body.setAttribute('style', 'pointer-events: none');
		document.documentElement.classList.add('dark');

		resetBetweenFiles(SETUP_FILE);

		expect(document.body.childElementCount).toBe(0);
		expect(document.body.attributes).toHaveLength(0);
		expect(document.documentElement.attributes).toHaveLength(0);
	});

	it('document listeners a file adds are removed when it ends', async () => {
		const restoreFileState = captureFileState();
		const onVisible = vi.fn();
		document.addEventListener('visibilitychange', onVisible);

		await restoreFileState();

		document.dispatchEvent(new Event('visibilitychange'));
		expect(onVisible).not.toHaveBeenCalled();
	});

	it('document listeners added before a file starts are kept', async () => {
		const onVisible = vi.fn();
		document.addEventListener('visibilitychange', onVisible);
		const restoreFileState = captureFileState();

		await restoreFileState();

		document.dispatchEvent(new Event('visibilitychange'));
		expect(onVisible).toHaveBeenCalledOnce();
		document.removeEventListener('visibilitychange', onVisible);
	});

	it('renders a component for the next test to check', () => {
		render(Marker);
		expect(screen.getByTestId('isolation-marker')).toBeInTheDocument();
	});

	it('a component rendered by an earlier test is gone', () => {
		expect(screen.queryByTestId('isolation-marker')).not.toBeInTheDocument();
	});
});
