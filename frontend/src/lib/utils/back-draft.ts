import { afterNavigate, beforeNavigate, snapshot } from '$app/navigation';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { BACK_DRAFTS_KEY } from '#lib/utils/offline-storage.ts';

type Drafts = Record<string, [owner: string | undefined, value: unknown]>;

function drafts(next?: Drafts): Drafts {
	if (next) sessionStorage.setItem(BACK_DRAFTS_KEY, JSON.stringify(next));
	return next ?? JSON.parse(sessionStorage.getItem(BACK_DRAFTS_KEY) || '{}');
}

export function keepDraftOnBack<T>(options: {
	id: string;
	capture: () => T;
	restore: (draft: T) => void;
	saving: () => boolean;
}): void {
	let leavingByGoto = false;
	beforeNavigate(navigation => (leavingByGoto = navigation.type === 'goto'));
	afterNavigate(() => (leavingByGoto = false));
	snapshot<string | null>({
		id: options.id,
		capture: () => {
			if (leavingByGoto || options.saving()) return null;
			const key = Math.random().toString(36).slice(2);
			try {
				const kept = Object.entries(drafts()).slice(-19);
				drafts({ ...Object.fromEntries(kept), [key]: [authStore.user?.id, options.capture()] });
				return key;
			} catch {
				return null;
			}
		},
		restore: key => {
			try {
				const all = drafts();
				const [owner, value] = all[key ?? ''] ?? [];
				delete all[key ?? ''];
				drafts(all);
				if (value !== undefined && owner === authStore.user?.id) options.restore(value as T);
			} catch {
				return;
			}
		}
	});
}
