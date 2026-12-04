import { untrack } from 'svelte';
import { afterNavigate, beforeNavigate, snapshot } from '$app/navigation';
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
	let submitted: string | null = null;
	beforeNavigate(navigation => (leavingByGoto = navigation.type === 'goto'));
	afterNavigate(() => (leavingByGoto = false));
	$effect.pre(() => {
		if (!options.saving()) return;
		try {
			submitted = draftJson(untrack(options.capture));
		} catch {
			submitted = null;
		}
	});
	snapshot<string | null>({
		id: options.id,
		capture: () => {
			const owner = authStore.user?.id;
			if (leavingByGoto || options.saving() || !owner) return null;
			const key = Math.random().toString(36).slice(2);
			try {
				const json = draftJson(options.capture());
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
