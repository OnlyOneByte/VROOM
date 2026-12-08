import { untrack } from 'svelte';
import { afterNavigate, beforeNavigate, snapshot } from '$app/navigation';
import { appStore } from '#lib/stores/app.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { BACK_DRAFTS_KEY } from '#lib/utils/offline-storage.ts';

type Drafts = Record<string, [owner: string, json: string]>;

function drafts(next?: Drafts): Drafts {
	if (next) sessionStorage.setItem(BACK_DRAFTS_KEY, JSON.stringify(next));
	return next ?? JSON.parse(sessionStorage.getItem(BACK_DRAFTS_KEY) || '{}');
}

function plainOnly(this: unknown, key: string, value: unknown): unknown {
	const raw = (this as Record<string, unknown>)[key];
	if (raw instanceof Date || raw instanceof Blob || raw instanceof Map || raw instanceof Set) {
		throw new TypeError(`A Back draft can hold only plain values; "${key}" is not one`);
	}
	return value;
}

export function draftJson(value: unknown): string {
	return JSON.stringify(value, plainOnly);
}

export function keepDraftOnBack<T>(options: {
	id: string;
	capture: () => T;
	restore: (draft: T) => void;
	saving: () => boolean;
}): void {
	let leavingByGoto = false;
	let navigating = false;
	let submitted: string | null = null;
	beforeNavigate(navigation => {
		leavingByGoto = navigation.type === 'goto';
		navigating = true;
	});
	afterNavigate(() => {
		leavingByGoto = false;
		navigating = false;
	});
	$effect.pre(() => {
		const isSaving = options.saving();
		untrack(() => {
			if (!isSaving) {
				if (!navigating) submitted = null;
				return;
			}
			try {
				submitted = draftJson(options.capture());
			} catch {
				submitted = null;
			}
		});
	});
	snapshot<string | null>({
		id: options.id,
		capture: () => {
			const owner = authStore.user?.id;
			if (leavingByGoto || options.saving() || !owner) return null;
			const key = Math.random().toString(36).slice(2);
			try {
				const value = options.capture();
				if (typeof value === 'string' && !value.trim()) return null;
				const json = draftJson(value);
				if (json === submitted) return null;
				const kept = Object.entries(drafts()).slice(-19);
				drafts({ ...Object.fromEntries(kept), [key]: [owner, json] });
				return key;
			} catch {
				return null;
			}
		},
		restore: key => {
			try {
				const all = drafts();
				const [owner, json] = all[key ?? ''] ?? [];
				delete all[key ?? ''];
				drafts(all);
				if (json && owner === authStore.user?.id) options.restore(JSON.parse(json) as T);
			} catch {
				return;
			}
		}
	});
}

export const EDIT_DRAFT_DROPPED =
	'This entry changed since you left it, so your unsaved edits were not kept.';

type EditDraft<T> = { version: string; base: string; value: T };

export function keepEditDraftOnBack<T>(options: {
	id: string;
	version: () => string | null;
	capture: () => T;
	compare?: (value: T) => unknown;
	apply: (value: T) => void;
	saving: () => boolean;
}): () => void {
	let pending: EditDraft<T> | null = null;
	let loadedVersion: string | null = null;
	let base = '';
	const fingerprint = () => {
		const value = options.capture();
		return draftJson(options.compare ? options.compare(value) : value);
	};
	const settle = () => {
		const saved = pending;
		if (!saved || loadedVersion === null) return;
		pending = null;
		if (!loadedVersion || saved.version !== loadedVersion || saved.base !== base) {
			appStore.addNotification({ type: 'info', message: EDIT_DRAFT_DROPPED });
			return;
		}
		options.apply(saved.value);
	};
	keepDraftOnBack<EditDraft<T> | ''>({
		id: options.id,
		capture: () => {
			const version = options.version();
			if (!version || version !== loadedVersion || fingerprint() === base) return '';
			return { version, base, value: options.capture() };
		},
		restore: saved => {
			pending = saved || null;
			settle();
		},
		saving: options.saving
	});
	return () => {
		loadedVersion = options.version() ?? '';
		base = loadedVersion ? fingerprint() : '';
		settle();
	};
}
