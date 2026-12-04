import { settingsStore } from '#lib/stores/settings.svelte.ts';
import type { UserSettings } from '#lib/types/index.ts';

export function createSettingsSaver(onResynced: () => void) {
	let savesInFlight = $state(0);
	let savesOverlapped = false;
	let saveGeneration = 0;
	let resyncing = false;

	async function resyncAfterSaves() {
		if (resyncing) return;
		resyncing = true;
		try {
			while (savesOverlapped) {
				savesOverlapped = false;
				const generation = saveGeneration;
				await settingsStore.load().catch(() => undefined);
				if (saveGeneration !== generation) {
					savesOverlapped = true;
					if (savesInFlight > 0) return;
				}
			}
			if (savesInFlight === 0) onResynced();
		} finally {
			resyncing = false;
		}
	}

	return {
		get busy() {
			return savesInFlight > 0;
		},
		async persist(updates: Partial<UserSettings>) {
			if (savesInFlight > 0) savesOverlapped = true;
			saveGeneration++;
			savesInFlight++;
			try {
				await settingsStore.update(updates);
			} finally {
				savesInFlight--;
				if (savesInFlight === 0) void resyncAfterSaves();
			}
		}
	};
}
