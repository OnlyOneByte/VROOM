import { dirname } from 'node:path';
import * as nodeTimers from 'node:timers';
import { vi } from 'vitest';

type ModuleNode = {
	evaluated: boolean;
	promise: unknown;
	exports: unknown;
	importers: Set<string>;
};

type WorkerState = { evaluatedModules?: { idToModuleMap?: Map<string, ModuleNode> } };

type HappyDomWindow = { happyDOM: { abort(): Promise<void> } };

type Timer = ReturnType<typeof setTimeout>;

type Release = () => void;

const WORKER_STATE_KEY = '__vitest_worker__';
const APP_SOURCE_ROOT = `${dirname(import.meta.dirname)}/`;
const START_PATH = '/';

function workerModuleGraph(): Map<string, ModuleNode> {
	const state = (globalThis as unknown as Record<string, WorkerState | undefined>)[
		WORKER_STATE_KEY
	];
	const graph = state?.evaluatedModules?.idToModuleMap;
	if (!graph) {
		throw new Error(
			'Vitest no longer exposes its worker module graph, so app modules cannot be reset between test files. Update src/test-utils/reset-between-files.ts for this Vitest version before keeping isolate: false.'
		);
	}
	return graph;
}

function isAppModule(id: string): boolean {
	return id.startsWith(APP_SOURCE_ROOT) && !id.includes('/node_modules/');
}

function resetAppModules(runningSetupFile: string): void {
	for (const [id, node] of workerModuleGraph()) {
		if (id === runningSetupFile || !isAppModule(id)) continue;
		node.promise = undefined;
		node.exports = undefined;
		node.evaluated = false;
		node.importers.clear();
	}
}

function restoreNodeTimers(): void {
	const { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate } =
		nodeTimers;
	Object.assign(globalThis, {
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		setImmediate,
		clearImmediate
	});
}

function resetDocument(): void {
	for (const element of [document.documentElement, document.body]) {
		for (const { name } of [...element.attributes]) element.removeAttribute(name);
	}
	document.body.replaceChildren();
}

export function resetBetweenFiles(runningSetupFile: string): void {
	resetAppModules(runningSetupFile);
	vi.useRealTimers();
	restoreNodeTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	history.replaceState(null, '', START_PATH);
	resetDocument();
}

function trackTimers(): Release {
	const { setTimeout, clearTimeout, setInterval, clearInterval } = globalThis;
	const pending = new Set<Timer>();

	globalThis.setTimeout = ((
		callback: (...args: unknown[]) => void,
		delay?: number,
		...args: unknown[]
	) => {
		const timer: Timer = setTimeout(
			(...callbackArgs: unknown[]) => {
				pending.delete(timer);
				callback(...callbackArgs);
			},
			delay,
			...args
		);
		pending.add(timer);
		return timer;
	}) as typeof globalThis.setTimeout;
	globalThis.setInterval = ((
		callback: (...args: unknown[]) => void,
		delay?: number,
		...args: unknown[]
	) => {
		const timer: Timer = setInterval(callback, delay, ...args);
		pending.add(timer);
		return timer;
	}) as typeof globalThis.setInterval;
	globalThis.clearTimeout = ((timer?: Timer) => {
		if (timer !== undefined) pending.delete(timer);
		clearTimeout(timer);
	}) as typeof globalThis.clearTimeout;
	globalThis.clearInterval = ((timer?: Timer) => {
		if (timer !== undefined) pending.delete(timer);
		clearInterval(timer);
	}) as typeof globalThis.clearInterval;

	return () => {
		for (const timer of pending) clearTimeout(timer);
		pending.clear();
		Object.assign(globalThis, { setTimeout, clearTimeout, setInterval, clearInterval });
	};
}

function trackListeners(target: EventTarget): Release {
	const own = Object.getOwnPropertyDescriptor(target, 'addEventListener');
	const add = target.addEventListener;
	const remove = target.removeEventListener;
	const added: Array<Parameters<EventTarget['addEventListener']>> = [];

	target.addEventListener = function (...listener: Parameters<EventTarget['addEventListener']>) {
		added.push(listener);
		return add.apply(this, listener);
	};

	return () => {
		for (const [type, callback, options] of added) {
			remove.call(target, type, callback, options);
		}
		if (own) Object.defineProperty(target, 'addEventListener', own);
		else delete (target as Partial<EventTarget>).addEventListener;
	};
}

const ASSIGNED_WINDOW_MEMBERS = [
	'addEventListener',
	'removeEventListener',
	'dispatchEvent',
	'fetch',
	'indexedDB',
	'scrollBy',
	'scrollTo'
] as const;

function restoreDescriptor(target: object, key: PropertyKey, original: PropertyDescriptor): void {
	const current = Object.getOwnPropertyDescriptor(target, key);
	const unchanged =
		current?.value === original.value &&
		current?.get === original.get &&
		current?.set === original.set;
	if (unchanged) return;
	if (!current || current.configurable) Object.defineProperty(target, key, original);
	else if (current.writable) Reflect.set(target, key, original.value);
}

function keepGlobals(): Release {
	const descriptors = [...new Set<object>([globalThis, window])].map(target => ({
		target,
		properties: Reflect.ownKeys(target).map(
			key => [key, Object.getOwnPropertyDescriptor(target, key)!] as const
		)
	}));
	const members = ASSIGNED_WINDOW_MEMBERS.map(key => [key, window[key]] as const);
	return () => {
		for (const { target, properties } of descriptors) {
			for (const [key, original] of properties) restoreDescriptor(target, key, original);
		}
		for (const [key, value] of members) {
			if (window[key] !== value) Reflect.set(window, key, value);
		}
	};
}

export function captureFileState(): () => Promise<void> {
	const releases = [trackTimers(), trackListeners(window), trackListeners(document), keepGlobals()];

	return async () => {
		vi.useRealTimers();
		for (const release of releases.reverse()) release();
		await (window as unknown as HappyDomWindow).happyDOM.abort();
	};
}
